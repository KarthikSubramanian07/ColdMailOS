import type { Contact, Env } from "./types";
import { hashText } from "./extract/cache";
import { contactKeys, emailKeyOf } from "./notion/sync";
import { isRoleAddress } from "./verify/email";

/**
 * Contacts the user removed. Notion no longer returns archived rows, so without
 * this list the next scrape would add them again. Hashed because KV keys are
 * limited to 512 bytes.
 */
async function removedKeys(contact: Contact): Promise<string[]> {
  // A shared mailbox or a missing name doesn't identify this one person.
  const keys = contactKeys(contact).filter(
    (k) =>
      k === emailKeyOf(contact.email) ? !isRoleAddress(contact.email!) : contact.contact_name.trim(),
  );
  return Promise.all(keys.map(async (k) => `removed:${await hashText(k)}`));
}

export async function rememberRemoved(env: Env, contact: Contact): Promise<void> {
  for (const key of await removedKeys(contact)) await env.KV.put(key, "1");
}

export async function wasRemoved(env: Env, contact: Contact): Promise<boolean> {
  for (const key of await removedKeys(contact)) {
    if ((await env.KV.get(key)) !== null) return true;
  }
  return false;
}
