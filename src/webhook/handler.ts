import type { Contact, Env } from "../types";
import { loadProfile } from "../config";
import {
  NotionClient,
  prop,
  readTitle,
  readRichText,
  readEmail,
  readCheckbox,
  readUrl,
  readSelect,
  type NotionPage,
} from "../notion/client";
import { PROPS, EMAIL_CONFIDENCE } from "../notion/schema";
import { draftEmail } from "../drafting/groq";
import { DraftUncertainError, createDraft } from "../gmail/drafts";
import { claimDraft, releaseDraft } from "../draftClaim";
import { checkSharedSecret } from "../security";
import { rememberRemoved } from "../removed";
import { isSuppressed, unsubscribeUrl } from "../suppress";
import { gatherInsight } from "../insight";
import { newTrackId, registerTracking, toTrackedHtml } from "../tracking";

/**
 * Handles the POST from Notion's "Send webhook" automations:
 *   - "Remove" checked      -> archive (remove) the row.
 *   - "Draft Email" checked -> draft a personalized email + create a Gmail draft.
 * Verifies the shared secret first.
 */
export async function handleWebhook(request: Request, env: Env): Promise<Response> {
  const body = await request.json().catch(() => null);

  // Notion webhook endpoint verification handshake - echo the token/challenge.
  const challenge = extractChallenge(body);
  if (challenge) return json({ challenge });

  if (!verifySecret(request, env)) return json({ error: "unauthorized" }, 401);

  const pageId = findPageId(body);
  if (!pageId) return json({ error: "no page id in payload" }, 400);

  try {
    const result = await processRow(env, pageId, new URL(request.url).origin);
    return json({ ok: true, ...result });
  } catch (err) {
    console.error("[webhook]", err);
    return json({ error: err instanceof Error ? err.message : String(err) }, 500);
  }
}

async function processRow(env: Env, pageId: string, origin: string) {
  const notion = new NotionClient(env);
  const page = await notion.getPage(pageId);

  // Remove takes precedence: archive and stop.
  if (readCheckbox(page, PROPS.remove)) {
    await rememberRemoved(env, readContact(page));
    await notion.archivePage(pageId);
    return { archived: true };
  }

  if (!readCheckbox(page, PROPS.trigger)) return { skipped: "trigger not checked" };
  if (!(await claimDraft(env, page.id))) return { skipped: "draft already in progress" };
  let keepClaim = false;
  try {
    return await draftRow(env, notion, page.id, origin);
  } catch (err) {
    keepClaim = err instanceof DraftUncertainError;
    throw err;
  } finally {
    await releaseDraft(env, page.id, keepClaim);
  }
}

function readContact(page: NotionPage): Contact {
  return {
    contact_name: readTitle(page, PROPS.contactName),
    role: readRichText(page, PROPS.role) || null,
    entity_name: readRichText(page, PROPS.entity) || null,
    email: readEmail(page, PROPS.email),
    context_summary: readRichText(page, PROPS.contextSummary) || null,
    backing_or_affiliation: readRichText(page, PROPS.backing) || null,
    profile_url: readUrl(page, PROPS.profileUrl),
  };
}

/** A draft whose link could not be saved to Notion; the next attempt saves it. */
const unsavedLinkKey = (pageId: string) => `draft-link:${pageId}`;

async function draftRow(env: Env, notion: NotionClient, pageId: string, origin: string) {
  // Read again: another webhook may have finished this row before we claimed it.
  const page = await notion.getPage(pageId);
  if (readUrl(page, PROPS.gmailDraft)) return { skipped: "draft already exists" };
  const unsavedLink = await env.KV.get(unsavedLinkKey(pageId));
  if (unsavedLink) {
    await notion.updatePage(pageId, { [PROPS.gmailDraft]: prop.url(unsavedLink) });
    await env.KV.delete(unsavedLinkKey(pageId));
    return { skipped: "draft already exists", gmailDraftLink: unsavedLink };
  }

  const contact = readContact(page);
  if (!contact.contact_name) return { skipped: "row has no name" };

  // Never draft to a suppressed (opted-out/bounced) address.
  if (contact.email && (await isSuppressed(env, contact.email))) {
    return { skipped: "suppressed" };
  }

  const profile = await loadProfile(env);

  // 1) Research the contact's own page for one specific, referenceable detail
  // (unless disabled), then draft the email grounded in it (mode from profile).
  const insight = env.ENABLE_INSIGHT !== "false" ? await gatherInsight(env, contact, profile) : null;
  const draft = await draftEmail(env, contact, profile, insight);

  // 2) Write the draft text back so it's visible in Notion.
  await notion.updatePage(pageId, {
    [PROPS.draftSubject]: prop.richText(draft.subject),
    [PROPS.draftBody]: prop.richText(draft.body),
  });

  // 3) Create the Gmail draft. Pre-fill the recipient unless verification graded
  // the address "Risky" (role/disposable/no-MX) - then leave To blank so you
  // add a verified address yourself before sending.
  const confidence = readSelect(page, PROPS.emailConfidence);
  const prefillTo = contact.email && confidence !== EMAIL_CONFIDENCE.risky ? contact.email : null;
  const listUnsubscribe = prefillTo
    ? await unsubscribeUrl(origin, env.WEBHOOK_SECRET, prefillTo)
    : undefined;

  // Optional engagement tracking (opt-in). Only meaningful with a recipient.
  const clicks = env.ENABLE_CLICK_TRACKING === "true";
  const opens = env.ENABLE_OPEN_TRACKING === "true";
  let html: string | undefined;
  if (prefillTo && (clicks || opens)) {
    const trackId = newTrackId();
    await registerTracking(env, trackId, pageId);
    html = toTrackedHtml(origin, trackId, draft.body, { clicks, opens });
  }

  const gmail = await createDraft(env, {
    to: prefillTo,
    subject: draft.subject,
    body: draft.body,
    from: profile.senderEmail,
    listUnsubscribe,
    html,
  });

  // 4) Save the draft link back into Notion.
  try {
    await notion.updatePage(pageId, { [PROPS.gmailDraft]: prop.url(gmail.link) });
  } catch (err) {
    await env.KV.put(unsavedLinkKey(pageId), gmail.link, { expirationTtl: 60 * 60 * 24 * 7 });
    throw err;
  }

  return {
    contact: contact.contact_name,
    recipientPrefilled: Boolean(prefillTo),
    emailConfidence: confidence,
    gmailDraftLink: gmail.link,
  };
}

//  Helpers 

function verifySecret(request: Request, env: Env): boolean {
  const url = new URL(request.url);
  const provided =
    request.headers.get("X-RMOS-Secret") ??
    request.headers.get("x-rmos-secret") ??
    url.searchParams.get("secret") ??
    "";
  return checkSharedSecret(provided, env.WEBHOOK_SECRET);
}

function extractChallenge(body: unknown): string | null {
  if (!body || typeof body !== "object") return null;
  const b = body as Record<string, unknown>;
  if (typeof b.challenge === "string") return b.challenge;
  if (typeof b.verification_token === "string") return b.verification_token;
  return null;
}

/** Dig the page id out of Notion's payload (shape varies by trigger type). */
function findPageId(body: unknown): string | null {
  if (!body || typeof body !== "object") return null;
  const b = body as Record<string, any>;
  const candidates = [b.data?.id, b.data?.page?.id, b.page?.id, b.entity?.id, b.record?.id, b.id];
  for (const c of candidates) if (typeof c === "string" && isUuid(c)) return c;
  return null;
}

function isUuid(s: string): boolean {
  return /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i.test(s);
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}
