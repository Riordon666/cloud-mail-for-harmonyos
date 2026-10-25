import { deviceInfo } from '@kit.BasicServicesKit'

// Old systems retain their existing UI. Never evaluate an API 26-only enum before the guard.
export class MailScrollGestureModifier implements AttributeModifier<CommonAttribute> {
  applyNormalAttribute(instance: CommonAttribute): void {
    if (deviceInfo.apiAvailable('26.0.0')) {
      instance.smartGestureShortcut({ enabled: true, selectable: false, action: GestureShortcut.PRIMARY })
    }
  }
}

export class MailAccessibilityModifier implements AttributeModifier<CommonAttribute> {
  private unread: boolean
  private starred: boolean
  private markRead: (() => void) | undefined
  private toggleStar: (() => void) | undefined

  constructor(unread: boolean, starred: boolean, markRead?: () => void, toggleStar?: () => void) {
    this.unread = unread
    this.starred = starred
    this.markRead = markRead
    this.toggleStar = toggleStar
  }

  applyNormalAttribute(instance: CommonAttribute): void {
    if (deviceInfo.apiAvailable('26.0.0')) {
      const actions: AccessibilityCustomAction[] = []
      const read = this.markRead
      const star = this.toggleStar
      if (this.unread && read !== undefined) {
        actions.push({ name: $r('app.string.mail_accessibility_mark_read'), onAction: read })
      }
      if (star !== undefined) {
        actions.push({ name: this.starred ? $r('app.string.mail_accessibility_unstar') :
          $r('app.string.mail_accessibility_star'), onAction: star })
      }
      // Only reversible mailbox actions; sending and deletion are not exposed as shortcuts.
      instance.accessibilityCustomActions(actions)
    }
  }
}

export class NextSectionFocusModifier implements AttributeModifier<CommonAttribute> {
  private nextId: string
  private includeDescendants: boolean
  constructor(nextId: string, includeDescendants: boolean = true) {
    this.nextId = nextId
    this.includeDescendants = includeDescendants
  }

  applyNormalAttribute(instance: CommonAttribute): void {
    if (deviceInfo.apiAvailable('26.0.0')) {
      // Sections resolve to their first accessible child; text inputs are addressed directly.
      instance.accessibilityNextFocusId(this.nextId, { isConsiderDescendants: this.includeDescendants })
    }
  }
}

export class MailSubjectTypographyModifier implements AttributeModifier<TextAttribute> {
  applyNormalAttribute(instance: TextAttribute): void {
    if (deviceInfo.apiAvailable('26.0.0')) {
      // NORMAL wrapping is required by the orphan-character optimizer. Do not rewrite the subject.
      instance.wordBreak(WordBreak.NORMAL).orphanCharOptimization(true)
    }
  }
}

export class MailBodyInputModifier implements AttributeModifier<TextAreaAttribute> {
  applyNormalAttribute(instance: TextAreaAttribute): void {
    new NextSectionFocusModifier('compose-attachments').applyNormalAttribute(instance)
    if (deviceInfo.apiAvailable('26.0.0')) {
      // This changes rendering only: saved/sent text, cursor edits and line breaks remain user-owned.
      instance.wordBreak(WordBreak.NORMAL).orphanCharOptimization(true)
    }
  }
}

export class MailWebScrollModifier implements AttributeModifier<WebAttribute> {
  applyNormalAttribute(instance: WebAttribute): void {
    if (deviceInfo.apiAvailable('26.0.0')) {
      // Lock to the initial gesture axis, not permanently to vertical: wide tables can still scroll sideways.
      instance.enableScrollDirectionalLock(true, ScrollDirectionalLockType.ALL)
    }
  }
}
