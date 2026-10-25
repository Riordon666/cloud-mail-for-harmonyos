import { MailDetailParams } from './MailModels'

export class MailNavigation {
  static openDetail(stack: NavPathStack, params: MailDetailParams): void {
    const names: string[] = stack.getAllPathName()
    if (names.length > 0 && names[names.length - 1] === 'DetailPage') {
      // Selecting another mail in the left pane replaces the reader, not the folder below it.
      stack.replacePathByName('DetailPage', params, false)
    } else {
      // Preserve other pages (especially an unsent draft) beneath a new reader.
      stack.pushPathByName('DetailPage', params)
    }
  }
}
