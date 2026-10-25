import { PromptAction } from '@kit.ArkUI'
import { HdsNavDestination, HdsNavDestinationTitleMode } from '@kit.UIDesignKit'
import { LengthMetrics } from '@kit.ArkUI'
import { ScrollEffectType, hdsMaterial } from '@kit.UIDesignKit'
import { RequestScope } from '../common/RequestScope'
import Constants from '../common/Constants'
import { AdminResult, AdminService, GlobalMail, GlobalMailPageResult } from '../common/AdminService'
import { AdminRequestGate, AdminRequestScope, AdminRequestTicket } from '../common/AdminRequestScope'
import { EmptyState } from '../components/EmptyState'

@Component
export struct GlobalMailPage {
  private text(resource: Resource): string {
    try { return this.getUIContext().getHostContext()?.resourceManager.getStringSync(resource.id) ?? '' }
    catch (err) { return '' }
  }

  @State isSubmitting: boolean = false
  private scroller: Scroller = new Scroller()
  @StorageLink('authRole') authRole: string = 'user'
  @StorageLink('adminMailRevision') @Watch('onMailRevision') mailRevision: number = 0
  @StorageLink('sessionRevision') @Watch('onSessionChanged') sessionRevision: number = 0
  @State mailList: GlobalMail[] = []
  @State senderKeyword: string = ''
  @State recipientKeyword: string = ''
  @State subjectKeyword: string = ''
  @State timeFilter: string = '全部'
  @State selectedMailIds: number[] = []
  @State deleteMailIds: number[] = []
  @State isLoading: boolean = false
  @State hasMore: boolean = false
  private nextCursor: number = 0
  private activeStartTime: string = ''
  private readonly pageSize: number = 50
  private requestGate: AdminRequestGate = new AdminRequestGate()
  private searchTimer: number = -1
  private visible: boolean = false
  private toast: PromptAction = this.getUIContext().getPromptAction()

  aboutToAppear(): void {
    this.visible = true
    AdminService.initialize()
    this.refreshMails()
  }

  aboutToDisappear(): void {
    this.visible = false
    this.requestGate.cancel()
    clearTimeout(this.searchTimer)
  }

  private onSessionChanged(): void {
    this.requestGate.cancel()
    this.mailList = []
    this.selectedMailIds = []
    this.deleteMailIds = []
    this.nextCursor = 0
    this.hasMore = false
    if (this.visible) {
      this.refreshMails()
    }
  }

  private onMailRevision(): void {
    this.refreshMails()
  }

  build() {
    HdsNavDestination() {
      if (this.authRole !== 'admin') {
        EmptyState({ icon: $r('sys.symbol.envelope'), message: this.text($r('app.string.review_ui_only_administrators_can_manage_all_mail')) })
      } else {
        Stack() {
          Scroll(this.scroller) {
            Column({ space: Constants.GAP_MEDIUM }) {
              Text(this.text($r('app.string.review_ui_all_mail')))
                .fontSize(Constants.FONT_SIZE_TITLE)
                .fontWeight(FontWeight.Bold)
                .fontColor($r('app.color.text_primary'))
                .width('100%')
              Text(this.text($r('app.string.review_ui_filter_by_sender_recipient_subject_and_time_deletions_take_effect')))
                .fontSize(Constants.FONT_SIZE_COMMON)
                .fontColor($r('app.color.text_secondary'))
                .width('100%')

              Column({ space: Constants.GAP_SMALL }) {
                TextInput({ placeholder: this.text($r('app.string.review_ui_sender')), text: this.senderKeyword })
                  .height(44)
                  .fontColor($r('app.color.text_primary'))
                  .placeholderColor($r('app.color.text_tertiary'))
                  .backgroundColor($r('app.color.card'))
                  .border({ width: 0.5, color: $r('app.color.divider') })
                  .borderRadius(Constants.RADIUS_SMALL)
                  .padding({ left: Constants.PADDING_INNER, right: Constants.PADDING_INNER })
                  .onChange((value: string) => { this.senderKeyword = value; this.scheduleSearch() })
                TextInput({ placeholder: this.text($r('app.string.review_ui_recipient')), text: this.recipientKeyword })
                  .height(44)
                  .fontColor($r('app.color.text_primary'))
                  .placeholderColor($r('app.color.text_tertiary'))
                  .backgroundColor($r('app.color.card'))
                  .border({ width: 0.5, color: $r('app.color.divider') })
                  .borderRadius(Constants.RADIUS_SMALL)
                  .padding({ left: Constants.PADDING_INNER, right: Constants.PADDING_INNER })
                  .onChange((value: string) => { this.recipientKeyword = value; this.scheduleSearch() })
                TextInput({ placeholder: this.text($r('app.string.review_ui_subject')), text: this.subjectKeyword })
                  .height(44)
                  .fontColor($r('app.color.text_primary'))
                  .placeholderColor($r('app.color.text_tertiary'))
                  .backgroundColor($r('app.color.card'))
                  .border({ width: 0.5, color: $r('app.color.divider') })
                  .borderRadius(Constants.RADIUS_SMALL)
                  .padding({ left: Constants.PADDING_INNER, right: Constants.PADDING_INNER })
                  .onChange((value: string) => { this.subjectKeyword = value; this.scheduleSearch() })
              }
              .width('100%')

              Row({ space: Constants.GAP_SMALL }) {
                this.TimeFilterButton('全部')
                this.TimeFilterButton('今天')
                this.TimeFilterButton('本周')
              }
              .width('100%')

              Row() {
                Toggle({ type: ToggleType.Checkbox, isOn: this.isAllFilteredSelected() })
                  .selectedColor($r('app.color.primary'))
                  .onChange((selected: boolean) => { this.toggleAllFiltered(selected) })
                Text(this.text($r('app.string.review_ui_select_loaded_results')) + this.selectedMailIds.length.toString() + this.text($r('app.string.review_ui_selected')))
                  .fontSize(Constants.FONT_SIZE_SMALL)
                  .fontColor($r('app.color.text_secondary'))
                  .margin({ left: 8 })
                Blank()
                Button(this.text($r('app.string.review_ui_delete_selected')), { type: ButtonType.Normal, stateEffect: true })
                  .height(34)
                  .fontSize(Constants.FONT_SIZE_SMALL)
                  .fontColor($r('app.color.danger'))
                  .backgroundColor($r('app.color.card'))
                  .enabled(!this.isSubmitting && this.selectedMailIds.length > 0)
                  .onClick(() => { this.openBatchDeleteDialog() })
              }
              .width('100%')

              if (this.isLoading && this.mailList.length === 0) {
                Text($r('app.string.admin_loading'))
                  .fontColor($r('app.color.text_secondary'))
              } else if (this.getFilteredMails().length === 0) {
                EmptyState({ icon: $r('sys.symbol.envelope'), message: this.text($r('app.string.review_ui_no_matching_mail')), iconSize: 40 })
                  .height(220)
              } else {
                Column({ space: Constants.GAP_SMALL }) {
                  ForEach(this.getFilteredMails(), (item: GlobalMail) => {
                    this.MailCard(item)
                  }, (item: GlobalMail): string => item.id.toString())
                }
                .width('100%')
              }
              if (this.hasMore) {
                Button(this.isLoading ? $r('app.string.admin_loading') : $r('app.string.admin_loading_more'))
                  .enabled(!this.isLoading)
                  .onClick(() => { this.loadMails(false) })
              } else if (this.mailList.length > 0 && !this.isLoading) {
                Text($r('app.string.admin_all_loaded'))
                  .fontColor($r('app.color.text_secondary'))
              }
              Blank().height(24)
            }
            .width('100%')
            .padding({ left: Constants.PADDING_EDGE, right: Constants.PADDING_EDGE, top: 16, bottom: 24 })
          }
          .width('100%')
          .height('100%')
      .scrollBar(BarState.Off)
      .clip(false)

          if (this.deleteMailIds.length > 0) {
            this.DeleteMailDialog()
          }
        }
        .width('100%')
        .height('100%')
      }
    }
    .titleBar({
      content: { title: { mainTitle: this.text($r('app.string.review_ui_all_mail')) } },
      avoidLayoutSafeArea: true,
      enableComponentSafeArea: true,
      style: {
        scrollEffectOpts: {
          enableScrollEffect: true,
          scrollEffectType: ScrollEffectType.GRADIENT_BLUR,
          blurEffectiveStartOffset: LengthMetrics.resource($r('app.float.title_blur_start')),
          blurEffectiveEndOffset: LengthMetrics.resource($r('app.float.title_blur_end'))
        },
        systemMaterialEffect: {
          materialType: hdsMaterial.MaterialType.ADAPTIVE,
          materialLevel: hdsMaterial.MaterialLevel.ADAPTIVE
        },
        originalStyle: {
          backgroundStyle: { maskExtraHeight: 0 }
        },
        scrollEffectStyle: {
          backgroundStyle: { maskExtraHeight: 0 }
        }
      }
    })
    .hideBackButton(false)
    .titleMode(HdsNavDestinationTitleMode.MINI)
    .bindToScrollable([this.scroller])
    .width('100%')
    .height('100%')
    .backgroundColor($r('app.color.background'))
  }

  @Builder
  private TimeFilterButton(label: string) {
    Button(label === '今天' ? $r('app.string.review_ui_today') :
      (label === '本周' ? $r('app.string.review_ui_this_week') : $r('app.string.review_ui_all')),
      { type: ButtonType.Normal, stateEffect: true })
      .height(32)
      .fontSize(Constants.FONT_SIZE_SMALL)
      .fontColor(this.timeFilter === label ? $r('sys.color.icon_on_primary') : $r('app.color.text_secondary'))
      .backgroundColor(this.timeFilter === label ? $r('app.color.primary') : $r('app.color.card'))
      .borderRadius(Constants.RADIUS_FULL)
      .padding({ left: 12, right: 12 })
      .onClick(() => { this.timeFilter = label; this.refreshMails() })
  }

  @Builder
  private MailCard(item: GlobalMail) {
    Row() {
      Toggle({ type: ToggleType.Checkbox, isOn: this.isMailSelected(item.id) })
        .selectedColor($r('app.color.primary'))
        .onChange((selected: boolean) => { this.toggleMail(item.id, selected) })
        .margin({ right: 10 })
      Column() {
        Row() {
          Text(item.subject)
            .fontSize(Constants.FONT_SIZE_SUBTITLE)
            .fontWeight(FontWeight.Medium)
            .fontColor($r('app.color.text_primary'))
            .layoutWeight(1)
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
          Text(item.time)
            .fontSize(Constants.FONT_SIZE_SMALL)
            .fontColor($r('app.color.text_tertiary'))
            .margin({ left: 8 })
        }
        .width('100%')
        Text(this.text($r('app.string.review_ui_from')) + item.sender)
          .fontSize(Constants.FONT_SIZE_SMALL)
          .fontColor($r('app.color.text_secondary'))
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .margin({ top: 5 })
        Text(this.text($r('app.string.review_ui_to')) + item.recipient)
          .fontSize(Constants.FONT_SIZE_SMALL)
          .fontColor($r('app.color.text_secondary'))
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .margin({ top: 3 })
        Button(this.text($r('app.string.review_ui_delete')), { type: ButtonType.Normal, stateEffect: true })
          .height(30)
          .fontSize(Constants.FONT_SIZE_SMALL)
          .fontColor($r('app.color.danger'))
          .backgroundColor($r('app.color.background'))
          .margin({ top: 8 })
          .enabled(!this.isSubmitting)
          .onClick(() => { this.openSingleDeleteDialog(item.id) })
      }
      .layoutWeight(1)
      .alignItems(HorizontalAlign.Start)
    }
    .width('100%')
    .padding(Constants.PADDING_CARD)
    .backgroundColor($r('app.color.card'))
    .borderRadius(Constants.RADIUS_CARD)
    .shadow(Constants.SHADOW_CARD)
  }

  @Builder
  private DeleteMailDialog() {
    Stack({ alignContent: Alignment.Center }) {
      Column()
        .width('100%')
        .height('100%')
        .backgroundColor($r('app.color.overlay'))
      Column({ space: Constants.GAP_MEDIUM }) {
        Text(this.text($r('app.string.review_ui_delete_mail')))
          .fontSize(Constants.FONT_SIZE_TITLE)
          .fontWeight(FontWeight.Bold)
          .fontColor($r('app.color.text_primary'))
          .width('100%')
        Text(this.text($r('app.string.review_ui_delete_the_selected')) + this.deleteMailIds.length.toString() + this.text($r('app.string.review_ui_messages_this_takes_effect_immediately')))
          .fontSize(Constants.FONT_SIZE_COMMON)
          .fontColor($r('app.color.text_secondary'))
          .width('100%')
        Row() {
          Button(this.text($r('app.string.review_ui_cancel')), { type: ButtonType.Normal, stateEffect: true })
            .layoutWeight(1)
            .height(44)
            .fontColor($r('app.color.text_primary'))
            .backgroundColor($r('app.color.background'))
            .enabled(!this.isSubmitting)
            .onClick(() => { this.closeDeleteDialog() })
          Button(this.text($r('app.string.review_ui_delete')), { type: ButtonType.Normal, stateEffect: true })
            .layoutWeight(1)
            .height(44)
            .fontColor($r('sys.color.icon_on_primary'))
            .backgroundColor($r('app.color.danger'))
            .margin({ left: Constants.GAP_MEDIUM })
            .enabled(!this.isSubmitting)
            .onClick(() => { this.deleteMails() })
        }
        .width('100%')
      }
      .width('100%')
      .margin({ left: Constants.PADDING_EDGE, right: Constants.PADDING_EDGE })
      .padding(20)
      .backgroundColor($r('app.color.card'))
      .borderRadius(Constants.RADIUS_CARD)
      .shadow(Constants.SHADOW_CARD)
    }
    .width('100%')
    .height('100%')
  }

  private async refreshMails(): Promise<void> {
    await this.loadMails(true)
  }

  private scheduleSearch(): void {
    this.requestGate.cancel()
    clearTimeout(this.searchTimer)
    this.mailList = []
    this.selectedMailIds = []
    this.deleteMailIds = []
    this.hasMore = false
    this.isLoading = true
    this.searchTimer = setTimeout(() => { this.refreshMails() }, 300)
  }

  private async loadMails(reset: boolean): Promise<void> {
    if (!this.visible || this.authRole !== 'admin' || (!reset && (this.isLoading || !this.hasMore))) {
      return
    }
    clearTimeout(this.searchTimer)
    const ticket: AdminRequestTicket = this.requestGate.start()
    if (reset) {
      this.mailList = []
      this.selectedMailIds = []
      this.deleteMailIds = []
      this.nextCursor = 0
      this.hasMore = false
      this.activeStartTime = AdminService.getMailStartTime(this.timeFilter)
    }
    this.isLoading = true
    try {
      const page: GlobalMailPageResult = await AdminService.getMails(this.recipientKeyword, this.senderKeyword,
        this.subjectKeyword, this.nextCursor, this.pageSize, this.activeStartTime)
      if (!this.requestGate.isCurrent(ticket)) {
        return
      }
      const result: GlobalMail[] = this.mailList.slice()
      for (let index = 0; index < page.list.length; index++) {
        const item: GlobalMail = page.list[index]
        if (!result.some((current: GlobalMail) => current.id === item.id)) {
          result.push(item)
        }
      }
      this.mailList = result
      this.nextCursor = page.nextCursor
      this.hasMore = page.hasMore
      this.removeMissingSelections()
    } catch (err) {
      if (this.requestGate.isCurrent(ticket)) {
        this.showToast((err as Error).message || this.text($r('app.string.review_ui_could_not_load_mail')))
      }
    } finally {
      if (this.requestGate.isCurrent(ticket)) {
        this.isLoading = false
      }
    }
  }

  private getFilteredMails(): GlobalMail[] {
    return this.mailList
  }

  private isMailSelected(mailId: number): boolean {
    for (let i = 0; i < this.selectedMailIds.length; i++) {
      if (this.selectedMailIds[i] === mailId) {
        return true
      }
    }
    return false
  }

  private isAllFilteredSelected(): boolean {
    const filtered: GlobalMail[] = this.getFilteredMails()
    if (filtered.length === 0) {
      return false
    }
    for (let i = 0; i < filtered.length; i++) {
      if (!this.isMailSelected(filtered[i].id)) {
        return false
      }
    }
    return true
  }

  private toggleMail(mailId: number, selected: boolean): void {
    const result: number[] = []
    let exists: boolean = false
    for (let i = 0; i < this.selectedMailIds.length; i++) {
      const selectedId: number = this.selectedMailIds[i]
      if (selectedId === mailId) {
        exists = true
        if (selected) {
          result.push(selectedId)
        }
      } else {
        result.push(selectedId)
      }
    }
    if (selected && !exists) {
      result.push(mailId)
    }
    this.selectedMailIds = result
  }

  private toggleAllFiltered(selected: boolean): void {
    const filtered: GlobalMail[] = this.getFilteredMails()
    if (selected) {
      const next: number[] = []
      for (let i = 0; i < this.selectedMailIds.length; i++) {
        next.push(this.selectedMailIds[i])
      }
      for (let i = 0; i < filtered.length; i++) {
        if (!this.isMailSelected(filtered[i].id)) {
          next.push(filtered[i].id)
        }
      }
      this.selectedMailIds = next
      return
    }
    const next: number[] = []
    for (let i = 0; i < this.selectedMailIds.length; i++) {
      let stillSelected: boolean = true
      for (let j = 0; j < filtered.length; j++) {
        if (this.selectedMailIds[i] === filtered[j].id) {
          stillSelected = false
          break
        }
      }
      if (stillSelected) {
        next.push(this.selectedMailIds[i])
      }
    }
    this.selectedMailIds = next
  }

  private openSingleDeleteDialog(mailId: number): void {
    this.deleteMailIds = [mailId]
  }

  private openBatchDeleteDialog(): void {
    const ids: number[] = []
    for (let i = 0; i < this.selectedMailIds.length; i++) {
      ids.push(this.selectedMailIds[i])
    }
    this.deleteMailIds = ids
  }

  private closeDeleteDialog(): void {
    this.deleteMailIds = []
  }

  private async deleteMails(): Promise<void> {
    if (this.isSubmitting) { return }
    const mutationScope: RequestScope = AdminRequestScope.capture()
    this.isSubmitting = true
    try {
      const result: AdminResult = await AdminService.deleteMails(this.deleteMailIds)
      if (!AdminRequestScope.isCurrent(mutationScope)) { return }
      if (!result.success) {
        this.showToast(result.message)
        return
      }
      this.closeDeleteDialog()
      await this.refreshMails()
      this.showToast(this.text($r('app.string.review_ui_mail_deleted')))
    } finally {
      this.isSubmitting = false
    }
  }

  private removeMissingSelections(): void {
    const next: number[] = []
    for (let i = 0; i < this.selectedMailIds.length; i++) {
      for (let j = 0; j < this.mailList.length; j++) {
        if (this.selectedMailIds[i] === this.mailList[j].id && !this.mailList[j].deleted) {
          next.push(this.selectedMailIds[i])
          break
        }
      }
    }
    this.selectedMailIds = next
  }

  private showToast(message: string): void {
    try {
      this.toast.openToast({ message: message, duration: 1500 })
    } catch (err) {
      console.error('openToast failed')
    }
  }
}
