/**
 * The recipient allowlist (`mail_recipient_allowlist`): the site's own
 * inboxes, kept by the owner in Admin → Email.
 *
 * The value rule on a plugin's email (`mailValueProblem`, and the check that
 * a value cannot finish an address the template began) protects strangers:
 * a plugin must not be able to put a link the owner never saw in front of
 * someone. The site's own inboxes are not strangers. A plugin's email to an
 * address on this list may therefore carry address-like values (a visitor's
 * email address, `z.B.`, `Hauptstr.5`, a web address), and may name a
 * `replyTo`. Nothing else changes: every other recipient, a member named by
 * id, and the core's own email keep the rule.
 */
import type { DbClient } from '../db/client'
import { isPluginMailTemplateKey, normalizeAllowlistedAddress } from '@core/mail'

/** A plugin asked for a `replyTo` it may not have. The message names no address. */
export class MailReplyToRefusedError extends Error {
  constructor() {
    super('replyTo is accepted only as one plain email address, on an email to an address on the recipient allowlist.')
    this.name = 'MailReplyToRefusedError'
  }
}

export async function listRecipientAllowlist(db: DbClient): Promise<string[]> {
  const { rows } = await db<{ address: string }>`select address from mail_recipient_allowlist order by address`
  return rows.map((row) => row.address)
}

/** Replace the whole list. Entries must already be normalized and checked. */
export async function saveRecipientAllowlist(db: DbClient, addresses: readonly string[]): Promise<void> {
  const unique = [...new Set(addresses)]
  await db.transaction(async (tx) => {
    await tx`delete from mail_recipient_allowlist`
    for (const address of unique) await tx`insert into mail_recipient_allowlist (address) values (${address})`
  })
}

export async function isRecipientAllowlisted(db: DbClient, address: string): Promise<boolean> {
  const { rows } = await db`select address from mail_recipient_allowlist where address = ${normalizeAllowlistedAddress(address)}`
  return rows.length > 0
}

/**
 * Whether this email is a plugin's, written to an address the plugin named
 * (not a member it named by id), and that address is on the list. Asked
 * when the email is accepted and again when it is sent, so an address the
 * owner has taken off the list in between gets nothing the rule refuses.
 */
export async function allowsAddressValues(
  db: DbClient,
  mail: { key: string; to: string; memberId?: string | null },
): Promise<boolean> {
  if (!isPluginMailTemplateKey(mail.key)) return false
  if (mail.memberId !== undefined && mail.memberId !== null) return false
  return isRecipientAllowlisted(db, mail.to)
}
