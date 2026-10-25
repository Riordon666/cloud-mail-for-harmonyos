import { preferences } from '@kit.ArkData'

export class MailImagePrivacy {
  private static readonly STORE: string = 'mail-image-consent-v1'

  static isTrusted(context: Context, scope: string, sender: string): boolean {
    if (sender.trim() === '') { return false }
    try {
      const store: preferences.Preferences = preferences.getPreferencesSync(context, { name: MailImagePrivacy.STORE })
      const values: string[] = JSON.parse(store.getSync('senders', '[]') as string) as string[]
      return Array.isArray(values) && values.indexOf(scope + '|' + sender.trim()) >= 0
    } catch (err) { return false }
  }

  static setTrusted(context: Context, scope: string, sender: string, trusted: boolean): void {
    if (sender.trim() === '') { return }
    const store: preferences.Preferences = preferences.getPreferencesSync(context, { name: MailImagePrivacy.STORE })
    const raw: string[] = JSON.parse(store.getSync('senders', '[]') as string) as string[]
    const key: string = scope + '|' + sender.trim()
    const values: string[] = Array.isArray(raw) ? raw.filter((value: string) => typeof value === 'string' && value !== key) : []
    if (trusted) { values.push(key) }
    // Keep the persisted allowlist bounded; evicting consent fails closed.
    store.putSync('senders', JSON.stringify(values.slice(-256)))
    store.flushSync()
  }

  static policy(mediaBase: string, attachmentBase: string, allowExternal: boolean): string {
    let images: string = 'data: blob:'
    for (const base of [mediaBase, attachmentBase]) {
      // Only configured HTTPS origins are trusted; never interpolate arbitrary HTML into CSP.
      const match: RegExpMatchArray | null = base.match(/^https:\/\/([A-Za-z0-9.\-]+(?::[0-9]+)?)(?:\/|$)/)
      if (match !== null) { images += ' https://' + match[1] }
    }
    if (allowExternal) { images += ' https:' }
    return "default-src 'none'; img-src " + images + "; style-src 'unsafe-inline'; font-src data:; " +
      "script-src 'none'; frame-src 'none'; object-src 'none'; connect-src 'none'; base-uri 'none'; form-action 'none'"
  }
}
