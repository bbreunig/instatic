/**
 * The recipient allowlist: the site's own inboxes. A plugin's email to one
 * of them may carry values the value rule otherwise refuses (a visitor's
 * email address, a web address, `z.B.`) and may set its own Reply-To. Every
 * other recipient keeps the rule. Only the owner changes it (`mail.allowlist.manage`);
 * each change is saved at once, behind step-up. Everyone else sees it read-only.
 */
import { useId, useState } from 'react'
import { hasCapability } from '@admin/access'
import { useCurrentAdminUser } from '@admin/sessionContext'
import { StepUpCancelledMessage, useStepUp } from '@admin/shared/StepUp'
import ws from '@admin/shared/SettingsWorkspace/SettingsWorkspace.module.css'
import { Button } from '@ui/components/Button'
import { Input } from '@ui/components/Input'
import { pushToast } from '@ui/components/Toast'
import { CloseIcon } from 'pixel-art-icons/icons/close'
import { isPlainMailAddress, normalizeAllowlistedAddress } from '@core/mail'
import { saveCmsMailRecipientAllowlist } from '@core/persistence'
import { getErrorMessage } from '@core/utils/errorMessage'
import styles from '../EmailPage.module.css'

export function RecipientAllowlist({ addresses, onChanged }: { addresses: string[]; onChanged: () => void }) {
  const { runStepUp } = useStepUp()
  const canEdit = hasCapability(useCurrentAdminUser(), 'mail.allowlist.manage')
  const inputId = useId()
  const [draft, setDraft] = useState('')
  const [saving, setSaving] = useState(false)

  const candidate = normalizeAllowlistedAddress(draft)
  const invalid = candidate !== '' && !isPlainMailAddress(candidate)
  const duplicate = addresses.includes(candidate)

  async function save(next: string[], done: string) {
    setSaving(true)
    try {
      await runStepUp(() => saveCmsMailRecipientAllowlist(next))
      onChanged()
      pushToast({ kind: 'success', title: done })
      return true
    } catch (err) {
      if (err instanceof Error && err.message === StepUpCancelledMessage) return false
      console.error('[RecipientAllowlist] save failed:', err)
      pushToast({ kind: 'error', title: 'Could not save the recipient allowlist', body: getErrorMessage(err, 'Unknown error') })
      return false
    } finally {
      setSaving(false)
    }
  }

  async function handleAdd(event: React.FormEvent) {
    event.preventDefault()
    if (candidate === '' || invalid || duplicate) return
    if (await save([...addresses, candidate], 'Address added to the allowlist')) setDraft('')
  }

  return (
    <form className={styles.defaultsForm} onSubmit={(event) => void handleAdd(event)}>
      <div className={ws.providerSetupField}>
        <label htmlFor={inputId}>Recipient allowlist<span>Optional</span></label>
        <div>
          <p>
            The site’s own inboxes. A plugin’s email to one of these addresses may contain email and web
            addresses in its values, and may set its own reply-to. Email to anyone else keeps the usual check.
          </p>
          {addresses.length > 0 && (
            <ul className={styles.allowlist}>
              {addresses.map((address) => (
                <li key={address}>
                  <span>{address}</span>
                  {canEdit && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      aria-label={`Remove ${address}`}
                      disabled={saving}
                      onClick={() => void save(addresses.filter((entry) => entry !== address), 'Address removed from the allowlist')}
                    >
                      <CloseIcon size={12} aria-hidden="true" />
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          )}
          {canEdit ? (
            <div className={styles.allowlistAdd}>
              <Input
                id={inputId}
                type="email"
                value={draft}
                onChange={(event) => setDraft(event.currentTarget.value)}
                placeholder="inbox@example.com"
                autoComplete="off"
              />
              <Button type="submit" variant="secondary" size="md" disabled={candidate === '' || invalid || duplicate} busy={saving}>
                Add
              </Button>
            </div>
          ) : (
            <p>Only the site owner can change this list.</p>
          )}
          {invalid && <span role="alert" className={styles.warning}>Enter one plain email address.</span>}
          {duplicate && <span role="status" className={styles.warning}>That address is already on the list.</span>}
        </div>
      </div>
    </form>
  )
}
