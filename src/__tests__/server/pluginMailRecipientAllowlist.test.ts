/**
 * The recipient allowlist for plugin email, end to end: a real plugin
 * package installed through the cms handler, running in its sandboxed
 * worker, against a real database.
 *
 * The owner keeps a list of the site's own inboxes in Admin → Email. A
 * plugin's email to an address on that list may carry values the value rule
 * otherwise refuses (an address, `z.B.`, `Hauptstr.5`, a web address), in
 * the body and in the subject, and may name a `replyTo`. Every other
 * recipient keeps the rule, and a member (named by id) is never on the list.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { strToU8, zipSync } from 'fflate'
import type { MailOverview } from '@core/mail'
import { hookBus } from '@core/plugins/hookBus'
import { handleCmsRequest } from '../../../server/handlers/cms'
import { listMailActivity } from '../../../server/mail/activity'
import { createMailConnector } from '../../../server/mail/connectors'
import { saveMailDefaults } from '../../../server/mail/defaults'
import { __resetMailQueuePauseForTesting, drainMailQueue } from '../../../server/mail/delivery'
import type { MailCarrier } from '../../../server/mail/send'
import { createMember } from '../../../server/members/repository'
import { handleServerRequest } from '../../../server/router'
import { createCapabilityTestHarness, readJson, type CapabilityTestHarness } from '../helpers/capabilityHarness'

const ORIGIN = 'http://localhost'
const PLUGIN_ID = 'acme.forms'
const MOUNT = `/_instatic/plugins/${PLUGIN_ID}`
const PERMISSIONS = ['cms.routes', 'cms.routes.public', 'mail.send', 'mail.send.external']
const INBOX = 'inbox@example.org'
const STRANGER = 'someone@example.com'

const PLUGIN_SOURCE = `
  export function activate(api) {
    api.cms.routes.public.post('/send', async (ctx) => {
      try {
        return { status: await api.cms.mail.send(ctx.body) }
      } catch (err) {
        return { error: String(err && err.message ? err.message : err) }
      }
    })
  }
`

const TEMPLATES = [
  {
    key: 'form.submitted',
    label: 'Form submitted',
    description: 'Sent to the site\'s inbox when a visitor sends the form.',
    variables: [
      { name: 'topic', label: 'Topic', sample: 'Question' },
      { name: 'email', label: 'Visitor address', sample: 'Ada Lovelace' },
      { name: 'message', label: 'Message', sample: 'Hello' },
    ],
    subject: 'Form: {topic}',
    body: 'From: {email}\n\n{message}',
  },
  {
    key: 'form.glued',
    label: 'Glued',
    description: 'Puts a value right against the template\'s own text.',
    variables: [{ name: 'topic', label: 'Topic', sample: '1042' }],
    subject: 'About {topic}',
    body: 'Order shop{topic} done.',
  },
]

/** One value per character the value rule refuses: `@`, `.`, `/`, `://`, `www.`. */
const ADDRESS_LIKE = {
  topic: 'www.example.org z.B. and/or Hauptstr.5',
  email: 'max@example.org',
  message: 'See https://example.org/path or www.example.org.\nz.B. Hauptstr.5, and/or write to max@example.org',
}

describe('the recipient allowlist for plugin email', () => {
  let h: CapabilityTestHarness
  let owner: string
  let uploadsDir: string

  beforeEach(async () => {
    uploadsDir = await mkdtemp(join(tmpdir(), 'plugin-mail-allowlist-'))
    h = await createCapabilityTestHarness({ uploadsDir })
    owner = await h.setupOwner()
    hookBus.reset()
    __resetMailQueuePauseForTesting()
    await installPlugin()
    await readyConnector()
  })

  afterEach(async () => {
    await h.cleanup()
    await rm(uploadsDir, { recursive: true, force: true })
  })

  async function installPlugin(): Promise<void> {
    const zipped = zipSync({
      'plugin.json': strToU8(JSON.stringify({
        id: PLUGIN_ID,
        name: 'Forms',
        version: '1.0.0',
        apiVersion: 1,
        permissions: PERMISSIONS,
        entrypoints: { server: 'server/index.js' },
        resources: [],
        adminPages: [],
        mail: { templates: TEMPLATES },
      })),
      'server/index.js': strToU8(PLUGIN_SOURCE),
    })
    const formData = new FormData()
    formData.set('file', new File([zipped], 'plugin.zip', { type: 'application/zip' }))
    formData.set('grantedPermissions', JSON.stringify(PERMISSIONS))
    const req = {
      url: `${ORIGIN}/admin/api/cms/plugins/package`,
      method: 'POST',
      headers: { get: (name: string) => (name.toLowerCase() === 'cookie' ? owner : null) },
      formData: async () => formData,
    } as unknown as Request
    const res = await handleCmsRequest(req, h.db, { uploadsDir })
    expect(res.status).toBeLessThan(300)
  }

  async function readyConnector(): Promise<void> {
    const { rows } = await h.db<{ id: string }>`select id from users limit 1`
    const connector = await createMailConnector(
      h.db,
      { kind: 'smtp', label: 'Relay', config: { host: 'smtp.example.com', port: 587, username: 'mailer' }, secret: 's' },
      rows[0].id,
    )
    await saveMailDefaults(
      h.db,
      { defaultConnectorId: connector.id, fromAddress: 'hello@example.com', fromName: 'Example', replyTo: 'office@example.com' },
      rows[0].id,
    )
  }

  async function send(body: unknown): Promise<Record<string, unknown>> {
    const req = new Request(`${ORIGIN}${MOUNT}/send`, { method: 'POST', body: JSON.stringify(body) })
    req.headers.set('content-type', 'application/json')
    req.headers.set('origin', ORIGIN)
    const res = await handleServerRequest(req, { db: h.db, uploadsDir })
    return (await res.json()) as Record<string, unknown>
  }

  const setAllowlist = (addresses: unknown, cookie = owner) =>
    h.cms('/admin/api/cms/mail/recipient-allowlist', { method: 'PUT', cookie, json: { addresses } })

  async function overview(): Promise<MailOverview> {
    const res = await h.cms('/admin/api/cms/mail', { cookie: owner })
    return (await readJson<{ overview: MailOverview }>(res)).overview
  }

  interface Carried { to: string; subject: string; text: string; html: string; replyTo: string }

  async function drain(): Promise<Carried[]> {
    const carried: Carried[] = []
    const carrier: MailCarrier = async (_connector, sender, mail) => {
      carried.push({ to: mail.to, subject: mail.subject, text: mail.text, html: mail.html ?? '', replyTo: sender.replyTo })
      return null
    }
    await drainMailQueue(h.db, { carrier, now: () => Date.now() + 5_000, random: () => 0.5, paceMs: 0 })
    return carried
  }

  const queued = async () => (await h.db`select id from mail_queue`).rows.length

  describe('in Admin → Email', () => {
    it('starts empty, saves the owner\'s list tidied, and takes addresses off again', async () => {
      expect((await overview()).recipientAllowlist).toEqual([])
      const res = await setAllowlist([' Inbox@Example.org ', 'team@example.org', 'inbox@example.org'])
      expect(res.status).toBe(200)
      expect((await readJson<{ overview: MailOverview }>(res)).overview.recipientAllowlist)
        .toEqual(['inbox@example.org', 'team@example.org'])
      expect((await overview()).recipientAllowlist).toEqual(['inbox@example.org', 'team@example.org'])
      expect((await setAllowlist(['team@example.org'])).status).toBe(200)
      expect((await overview()).recipientAllowlist).toEqual(['team@example.org'])
      expect((await setAllowlist([])).status).toBe(200)
      expect((await overview()).recipientAllowlist).toEqual([])
    })

    it('refuses an entry that is not one plain address, and keeps the list as it was', async () => {
      await setAllowlist([INBOX])
      for (const bad of ['not-an-address', 'a@example.org, b@example.org', 'Name <a@example.org>', 'a@example.org\r\nBcc: b@example.org', '']) {
        expect({ bad, status: (await setAllowlist([bad])).status }).toEqual({ bad, status: 400 })
      }
      expect((await overview()).recipientAllowlist).toEqual([INBOX])
    })

    it('is the owner\'s alone to change, with a fresh step-up: an admin or a mail manager is refused', async () => {
      const editor = await h.createRoleUser({ name: 'Writer', slug: 'writer', capabilities: ['content.edit.any'] })
      expect((await setAllowlist([INBOX], editor.cookie)).status).toBe(403)
      const manager = await h.createRoleUser({ name: 'Mailer', slug: 'mailer', capabilities: ['mail.manage'] })
      expect((await setAllowlist([INBOX], await h.stepUp(manager.cookie))).status).toBe(403)
      await h.createUser({ email: 'admin@example.org', roleId: 'admin' })
      const admin = await h.stepUp(await h.sessionForEmail('admin@example.org'))
      expect((await setAllowlist([INBOX], admin)).status).toBe(403)
      // An admin still sees the list: the Email workspace is theirs.
      expect((await readJson<{ overview: MailOverview }>(await h.cms('/admin/api/cms/mail', { cookie: admin }))).overview.recipientAllowlist)
        .toEqual([])
      const { rows } = await h.db<{ email: string }>`select email from users where role_id = 'owner'`
      const unconfirmed = await setAllowlist([INBOX], await h.sessionForEmail(rows[0].email))
      expect(unconfirmed.status).toBe(401)
      expect(await unconfirmed.json()).toEqual({ error: 'step_up_required' })
      expect((await setAllowlist([INBOX], owner)).status).toBe(200)
    })

    it('cannot be handed to another role: the capability is the owner\'s', async () => {
      const res = await h.cms('/admin/api/cms/roles', {
        method: 'POST',
        cookie: owner,
        json: { name: 'Inboxes', slug: 'inboxes', description: '', capabilities: ['mail.allowlist.manage'] },
      })
      expect(res.status).toBe(400)
      expect(await res.text()).toContain('mail.allowlist.manage is reserved for the Owner role')
    })
  })

  describe('values a plugin may send', () => {
    it('lets an email to an allowlisted address carry `@`, `.`, `/`, `://` and `www.` in its body and subject', async () => {
      await setAllowlist(['Inbox@Example.org'])
      expect(await send({ template: 'form.submitted', to: { address: INBOX }, variables: ADDRESS_LIKE }))
        .toEqual({ status: 'queued' })
      const [mail] = await drain()
      expect(mail.to).toBe(INBOX)
      expect(mail.subject).toBe(`Form: ${ADDRESS_LIKE.topic}`)
      expect(mail.text).toContain('From: max@example.org')
      expect(mail.text).toContain('See https://example.org/path or www.example.org.')
      expect(mail.text).toContain('z.B. Hauptstr.5, and/or write to max@example.org')
      expect(mail.html).toContain('max@example.org')
      // Still text, never a link the template did not write.
      expect(mail.html).not.toContain('href="https://example.org/path"')
    })

    it('lets such a value sit right against the template\'s own text for an allowlisted address', async () => {
      await setAllowlist([INBOX])
      expect(await send({ template: 'form.glued', to: { address: INBOX }, variables: { topic: '.example' } }))
        .toEqual({ status: 'queued' })
      expect((await drain())[0].text).toBe('Order shop.example done.')
    })

    it('keeps the rule for every other address: the same values are refused and nothing is queued', async () => {
      await setAllowlist([INBOX])
      for (const [name, value] of Object.entries(ADDRESS_LIKE)) {
        const answer = await send({ template: 'form.submitted', to: { address: STRANGER }, variables: { topic: 'a', email: 'a', message: 'a', [name]: value } })
        expect({ name, error: String(answer.error).slice(0, 22) }).toEqual({ name, error: 'variable_not_allowed: ' })
      }
      expect(String((await send({ template: 'form.glued', to: { address: STRANGER }, variables: { topic: '.example' } })).error))
        .toStartWith('template_invalid:')
      expect(await queued()).toBe(0)
      expect((await listMailActivity(h.db)).entries).toHaveLength(0)
    })

    it('keeps the rule for a member, even one whose address is on the list', async () => {
      await setAllowlist([INBOX])
      const member = await createMember(h.db, { email: INBOX, passwordHash: 'x', profile: {}, verified: true })
      const answer = await send({ template: 'form.submitted', to: { member: member!.id }, variables: ADDRESS_LIKE })
      expect(String(answer.error)).toStartWith('variable_not_allowed:')
      expect(await queued()).toBe(0)
    })

    it('still refuses a control character for an allowlisted address', async () => {
      await setAllowlist([INBOX])
      const answer = await send({ template: 'form.submitted', to: { address: INBOX }, variables: { ...ADDRESS_LIKE, topic: 'bell\u0007' } })
      expect(String(answer.error)).toStartWith('variable_not_allowed:')
    })

    it('does not send what was queued for an address the owner has since taken off the list', async () => {
      await setAllowlist([INBOX])
      expect(await send({ template: 'form.submitted', to: { address: INBOX }, variables: ADDRESS_LIKE })).toEqual({ status: 'queued' })
      await setAllowlist([])
      expect(await drain()).toEqual([])
      const [entry] = (await listMailActivity(h.db)).entries
      expect(entry.status).toBe('failed')
      expect(await queued()).toBe(0)
    })
  })

  describe('replyTo', () => {
    const plain = { topic: 'Question', email: 'visitor', message: 'Hello' }

    it('sets the Reply-To of an email to an allowlisted address, and keeps it encrypted while it waits', async () => {
      await setAllowlist([INBOX])
      expect(await send({ template: 'form.submitted', to: { address: INBOX }, variables: plain, replyTo: 'Visitor.Name+tag@example.com' }))
        .toEqual({ status: 'queued' })
      const { rows } = await h.db<{ payload_ciphertext: Uint8Array; to_address: string }>`select payload_ciphertext, to_address from mail_queue`
      expect(new TextDecoder().decode(rows[0].payload_ciphertext)).not.toContain('Visitor.Name')
      const [mail] = await drain()
      expect(mail.replyTo).toBe('Visitor.Name+tag@example.com')
    })

    it('leaves the site\'s own Reply-To on an email that names none', async () => {
      await setAllowlist([INBOX])
      await send({ template: 'form.submitted', to: { address: INBOX }, variables: plain })
      expect((await drain())[0].replyTo).toBe('office@example.com')
    })

    it('is refused as template_invalid for an address that is not on the list, or a member', async () => {
      await setAllowlist([INBOX])
      const answer = await send({ template: 'form.submitted', to: { address: STRANGER }, variables: plain, replyTo: 'visitor@example.com' })
      expect(String(answer.error)).toStartWith('template_invalid:')
      expect(String(answer.error)).not.toContain('visitor@example.com')
      const member = await createMember(h.db, { email: INBOX, passwordHash: 'x', profile: {}, verified: true })
      expect(String((await send({ template: 'form.submitted', to: { member: member!.id }, variables: plain, replyTo: 'visitor@example.com' })).error))
        .toStartWith('template_invalid:')
      expect(await queued()).toBe(0)
    })

    it('is refused as template_invalid unless it is one plain address, so it cannot add a header', async () => {
      await setAllowlist([INBOX])
      for (const replyTo of [
        'visitor@example.com\r\nBcc: victim@example.org',
        'visitor@example.com\nBcc: victim@example.org',
        'visitor@example.com x',
        'visitor@example.com, victim@example.org',
        'visitor@example.com;victim@example.org',
        'Visitor <visitor@example.com>',
        '"victim@example.org" <visitor@example.com>',
        'visitor@example.com (comment)',
        ' visitor@example.com',
        'visitor@@example.com',
        'a@b@example.com',
        'visitor@localhost',
        'visitor@example..com',
        '.visitor@example.com',
        'visitor',
        '',
        `${'a'.repeat(250)}@example.com`,
        42,
        // Encoded line breaks a later decoder could restore.
        'visitor%0d%0aBcc:victim@example.org',
        'visitor%0D%0A@example.com',
        'visitor=0D=0ABcc=3Avictim@example.org',
        '=?utf-8?q?visitor=0D=0ABcc:victim?=@example.com',
        '=?utf-8?b?dmlzaXRvcg==?=@example.com',
        'visitor?@example.com',
      ]) {
        const answer = await send({ template: 'form.submitted', to: { address: INBOX }, variables: plain, replyTo })
        expect({ replyTo, error: String(answer.error).slice(0, 17) }).toEqual({ replyTo, error: 'template_invalid:' })
      }
      expect(await queued()).toBe(0)
    })

    it('is dropped from what was queued when the owner takes the address off the list', async () => {
      await setAllowlist([INBOX])
      await send({ template: 'form.submitted', to: { address: INBOX }, variables: plain, replyTo: 'visitor@example.com' })
      await setAllowlist([])
      expect(await drain()).toEqual([])
      expect((await listMailActivity(h.db)).entries[0].status).toBe('failed')
    })
  })
})
