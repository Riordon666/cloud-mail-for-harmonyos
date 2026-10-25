import { PromptAction } from '@kit.ArkUI'
import { HdsNavDestination, HdsNavDestinationTitleMode } from '@kit.UIDesignKit'
import { LengthMetrics } from '@kit.ArkUI'
import { ScrollEffectType, hdsMaterial } from '@kit.UIDesignKit'
import Constants from '../common/Constants'
import { AdminResult, AdminRole, AdminService, RegistrationCode } from '../common/AdminService'
import { EmptyState } from '../components/EmptyState'
import { AdminRequestGate, AdminRequestScope, AdminRequestTicket } from '../common/AdminRequestScope'
import { RequestScope } from '../common/RequestScope'

@Component
export struct RegistrationCodePage {
  private text(resource: Resource): string {
    try { return this.getUIContext().getHostContext()?.resourceManager.getStringSync(resource.id) ?? '' }
    catch (err) { return '' }
  }

  @State isSubmitting: boolean = false
  private scroller: Scroller = new Scroller()
  @StorageLink('authRole') authRole: string = 'user'
  @StorageLink('registrationCodeRevision') @Watch('onCodeRevision') codeRevision: number = 0
  @StorageLink('adminRoleRevision') @Watch('onRoleRevision') roleRevision: number = 0
  @StorageLink('sessionRevision') @Watch('onSessionChanged') sessionRevision: number = 0
  @State codeList: RegistrationCode[] = []
  @State roleList: AdminRole[] = []
  @State showGenerateDialog: boolean = false
  @State generateCount: string = '1'
  @State expiryDays: string = '30'
  @State isGenerating: boolean = false
  @State isLoading: boolean = false
  @State loadFailed: boolean = false
  @State visibleCount: number = 50
  @State keyword: string = ''
  @State usedFilter: number = -1
  private searchTimer: number = -1
  @State selectedRoleId: string = 'user'
  @State deleteCodeId: number = 0
  @State deleteCodeValue: string = ''
  private toast: PromptAction = this.getUIContext().getPromptAction()
  private requestGate: AdminRequestGate = new AdminRequestGate()
  private visible: boolean = false

  aboutToAppear(): void {
    this.visible = true
    AdminService.initialize()
    this.refreshData()
  }

  aboutToDisappear(): void {
    this.visible = false
    this.requestGate.cancel()
    clearTimeout(this.searchTimer)
  }

  private onSessionChanged(): void {
    this.requestGate.cancel()
    this.codeList = []
    this.visibleCount = 50
    this.keyword = ''
    this.usedFilter = -1
    this.roleList = []
    this.showGenerateDialog = false
    this.closeDeleteDialog()
    if (this.visible) {
      this.refreshData()
    }
  }

  private onCodeRevision(): void {
    this.refreshData()
  }

  private onRoleRevision(): void {
    this.roleList = []
    this.refreshData()
  }

  build() {
    HdsNavDestination() {
      if (this.authRole !== 'admin') {
        EmptyState({ icon: $r('sys.symbol.doc'), message: this.text($r('app.string.review_ui_only_administrators_can_manage_registration_codes')) })
      } else {
        Stack({ alignContent: Alignment.TopStart }) {
          Scroll(this.scroller) {
            Column({ space: Constants.GAP_MEDIUM }) {
              Row() {
                Column() {
                  Text(this.text($r('app.string.review_ui_registration_codes')))
                    .fontSize(Constants.FONT_SIZE_TITLE)
                    .fontWeight(FontWeight.Bold)
                    .fontColor($r('app.color.text_primary'))
                  Text(this.text($r('app.string.review_ui_generate_codes_and_assign_roles_filter_by_remaining_uses_records_')))
                    .fontSize(Constants.FONT_SIZE_COMMON)
                    .fontColor($r('app.color.text_secondary'))
                    .margin({ top: 4 })
                }
                .layoutWeight(1)
                .alignItems(HorizontalAlign.Start)
                Button(this.text($r('app.string.review_ui_generate_batch')), { type: ButtonType.Capsule, stateEffect: true })
                  .enabled(!this.isGenerating && this.roleList.length > 0)
                  .height(40)
                  .fontSize(Constants.FONT_SIZE_SMALL)
                  .fontColor($r('sys.color.icon_on_primary'))
                  .backgroundColor($r('app.color.primary'))
                  .onClick(() => { this.openGenerateDialog() })
              }
              .width('100%')

              TextInput({ placeholder: $r('app.string.review_code_search'), text: this.keyword })
                .onChange((value: string) => {
                  this.keyword = value
                  this.requestGate.cancel()
                  this.codeList = []
                  this.isLoading = true
                  clearTimeout(this.searchTimer)
                  this.searchTimer = setTimeout(() => { this.refreshData() }, 300)
                })
              Row({ space: Constants.GAP_SMALL }) {
                this.UsageFilter(-1, $r('app.string.review_all'))
                this.UsageFilter(0, $r('app.string.review_code_unused'))
                this.UsageFilter(1, $r('app.string.review_code_used'))
              }.width('100%')
              Text($r('app.string.review_code_filter_scope', this.codeList.length))
                .fontSize(Constants.FONT_SIZE_SMALL).fontColor($r('app.color.text_secondary'))
              if (this.loadFailed) {
                Text($r('app.string.review_codes_failed')).fontColor($r('app.color.danger'))
              }
              if (this.getFilteredCodes().length === 0 && !this.isLoading) {
                EmptyState({ icon: $r('sys.symbol.doc'), message: this.text($r('app.string.review_ui_no_matching_registration_codes')), iconSize: 40 })
                  .height(220)
              } else {
                Column({ space: Constants.GAP_SMALL }) {
                  ForEach(this.getFilteredCodes().slice(0, this.visibleCount), (item: RegistrationCode) => {
                    this.CodeCard(item)
                  }, (item: RegistrationCode): string => item.id.toString())
                }
                .width('100%')
              }
              if (this.getFilteredCodes().length > this.visibleCount || this.loadFailed || this.isLoading) {
                Button(this.isLoading ? $r('app.string.admin_loading') : $r('app.string.admin_loading_more'))
                  .enabled(!this.isLoading)
                  .onClick(() => {
                    if (this.loadFailed) { this.refreshData() } else { this.visibleCount += 50 }
                  })
              } else {
                Text($r('app.string.admin_all_loaded')).fontColor($r('app.color.text_secondary'))
              }
              Blank().height(24)
            }
            .width('100%')
            .padding({ left: Constants.PADDING_EDGE, right: Constants.PADDING_EDGE, top: 16, bottom: 24 })
          }
          .width('100%')
          .height('100%')
          .align(Alignment.TopStart)
      .scrollBar(BarState.Off)
      .clip(false)
          if (this.showGenerateDialog) {
            this.GenerateCodeDialog()
          }
          if (this.deleteCodeId !== 0) {
            this.DeleteCodeDialog()
          }
        }
        .width('100%')
        .height('100%')
      }
    }
    .titleBar({
      content: { title: { mainTitle: this.text($r('app.string.review_ui_registration_codes')) } },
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
  private UsageFilter(value: number, label: Resource) {
    Button(label)
      .fontColor(this.usedFilter === value ? $r('sys.color.icon_on_primary') : $r('app.color.text_secondary'))
      .backgroundColor(this.usedFilter === value ? $r('app.color.primary') : $r('app.color.card'))
      .onClick(() => { this.usedFilter = value; this.visibleCount = 50 })
  }

  private getFilteredCodes(): RegistrationCode[] {
    const keyword: string = this.keyword.trim().toLowerCase()
    return this.codeList.filter((item: RegistrationCode) =>
      (this.usedFilter < 0 || item.used === (this.usedFilter === 1)) &&
      (keyword === '' || item.code.toLowerCase().startsWith(keyword)))
  }

  @Builder
  private CodeCard(item: RegistrationCode) {
    Column({ space: Constants.GAP_SMALL }) {
      Row() {
        Text(item.code)
          .fontSize(Constants.FONT_SIZE_SUBTITLE)
          .fontWeight(FontWeight.Bold)
          .fontColor($r('app.color.text_primary'))
          .layoutWeight(1)
        Text(item.used ? this.text($r('app.string.review_ui_uses_exhausted')) : this.text($r('app.string.review_ui_uses_remaining')))
          .fontSize(Constants.FONT_SIZE_SMALL)
          .fontColor(item.used ? $r('app.color.text_tertiary') : $r('app.color.primary'))
          .padding({ left: 8, right: 8, top: 4, bottom: 4 })
          .borderRadius(Constants.RADIUS_FULL)
          .backgroundColor($r('app.color.background'))
      }
      .width('100%')
      Text(this.text($r('app.string.review_ui_role_5')) + this.getRoleName(item.roleId) + this.text($r('app.string.review_ui_created')) + item.createdAt)
        .fontSize(Constants.FONT_SIZE_SMALL)
        .fontColor($r('app.color.text_secondary'))
        .width('100%')
      if (item.used && item.usedBy !== '') {
        Text(this.text($r('app.string.review_ui_used_by')) + item.usedBy)
          .fontSize(Constants.FONT_SIZE_SMALL)
          .fontColor($r('app.color.text_secondary'))
          .width('100%')
      }
      Button(this.text($r('app.string.review_ui_delete')), { type: ButtonType.Normal, stateEffect: true })
        .height(30)
        .fontSize(Constants.FONT_SIZE_SMALL)
        .fontColor($r('app.color.danger'))
        .backgroundColor($r('app.color.background'))
        .enabled(!this.isSubmitting)
        .onClick(() => { this.openDeleteDialog(item) })
    }
    .width('100%')
    .padding(Constants.PADDING_CARD)
    .backgroundColor($r('app.color.card'))
    .borderRadius(Constants.RADIUS_CARD)
    .shadow(Constants.SHADOW_CARD)
  }

  @Builder
  private GenerateCodeDialog() {
    Stack({ alignContent: Alignment.Center }) {
      Column()
        .width('100%')
        .height('100%')
        .backgroundColor($r('app.color.overlay'))
      Column({ space: Constants.GAP_MEDIUM }) {
        Text(this.text($r('app.string.review_ui_generate_registration_codes')))
          .fontSize(Constants.FONT_SIZE_TITLE)
          .fontWeight(FontWeight.Bold)
          .fontColor($r('app.color.text_primary'))
          .width('100%')
        Text($r('app.string.admin_code_generate_hint'))
          .fontSize(Constants.FONT_SIZE_SMALL)
          .fontColor($r('app.color.text_secondary'))
          .width('100%')
        TextInput({ placeholder: this.text($r('app.string.review_ui_quantity')), text: this.generateCount })
          .enabled(!this.isGenerating)
          .type(InputType.Number)
          .height(46)
          .fontColor($r('app.color.text_primary'))
          .placeholderColor($r('app.color.text_tertiary'))
          .backgroundColor($r('app.color.background'))
          .border({ width: 0.5, color: $r('app.color.divider') })
          .borderRadius(Constants.RADIUS_SMALL)
          .padding({ left: Constants.PADDING_INNER, right: Constants.PADDING_INNER })
          .onChange((value: string) => { this.generateCount = value })
        Text($r('app.string.admin_code_expiry_days'))
          .fontSize(Constants.FONT_SIZE_SMALL)
          .fontColor($r('app.color.text_secondary'))
          .width('100%')
        TextInput({ placeholder: $r('app.string.admin_code_expiry_hint'), text: this.expiryDays })
          .type(InputType.Number)
          .enabled(!this.isGenerating)
          .height(46)
          .fontColor($r('app.color.text_primary'))
          .backgroundColor($r('app.color.background'))
          .borderRadius(Constants.RADIUS_SMALL)
          .onChange((value: string) => { this.expiryDays = value })
        Text(this.text($r('app.string.review_ui_role_after_registration')))
          .fontSize(Constants.FONT_SIZE_SUBTITLE)
          .fontWeight(FontWeight.Medium)
          .fontColor($r('app.color.text_primary'))
          .width('100%')
        Flex({ wrap: FlexWrap.Wrap }) {
          ForEach(this.roleList, (role: AdminRole) => {
            Button(role.name, { type: ButtonType.Normal, stateEffect: true })
              .enabled(!this.isGenerating)
              .height(34)
              .fontSize(Constants.FONT_SIZE_SMALL)
              .fontColor(this.selectedRoleId === role.id ? $r('sys.color.icon_on_primary') : $r('app.color.text_secondary'))
              .backgroundColor(this.selectedRoleId === role.id ? $r('app.color.primary') : $r('app.color.background'))
              .margin({ right: 8, bottom: 8 })
              .onClick(() => { this.selectedRoleId = role.id })
          }, (role: AdminRole): string => role.id)
        }
        .width('100%')
        Row() {
          Button(this.text($r('app.string.review_ui_cancel')), { type: ButtonType.Normal, stateEffect: true })
            .layoutWeight(1)
            .height(44)
            .fontColor($r('app.color.text_primary'))
            .backgroundColor($r('app.color.background'))
            .onClick(() => { this.closeGenerateDialog() })
            .enabled(!this.isGenerating)
          Button(this.text($r('app.string.review_ui_generate')), { type: ButtonType.Normal, stateEffect: true })
            .enabled(!this.isGenerating)
            .layoutWeight(1)
            .height(44)
            .fontColor($r('sys.color.icon_on_primary'))
            .backgroundColor($r('app.color.primary'))
            .margin({ left: Constants.GAP_MEDIUM })
            .onClick(() => { this.generateCodes() })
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

  @Builder
  private DeleteCodeDialog() {
    Stack({ alignContent: Alignment.Center }) {
      Column()
        .width('100%')
        .height('100%')
        .backgroundColor($r('app.color.overlay'))
      Column({ space: Constants.GAP_MEDIUM }) {
        Text(this.text($r('app.string.review_ui_delete_registration_code')))
          .fontSize(Constants.FONT_SIZE_TITLE)
          .fontWeight(FontWeight.Bold)
          .fontColor($r('app.color.text_primary'))
          .width('100%')
        Text(this.text($r('app.string.review_ui_delete_6')) + this.deleteCodeValue + this.text($r('app.string.review_ui_suffix_7')))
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
            .onClick(() => { this.deleteCode() })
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

  private async refreshData(): Promise<void> {
    clearTimeout(this.searchTimer)
    if (!this.visible || this.authRole !== 'admin') {
      return
    }
    const ticket: AdminRequestTicket = this.requestGate.start()
    this.visibleCount = 50
    this.isLoading = true
    this.loadFailed = false
    try {
      const codes: RegistrationCode[] = await AdminService.getRegistrationCodes(this.keyword)
      if (!this.requestGate.isCurrent(ticket)) {
        return
      }
      const roles: AdminRole[] = this.roleList.length > 0 ? this.roleList : await AdminService.getRoles()
      if (!this.requestGate.isCurrent(ticket)) {
        return
      }
      this.codeList = codes
      this.roleList = roles
    } catch (err) {
      if (this.requestGate.isCurrent(ticket)) {
        this.loadFailed = true
        this.showToast(this.text($r('app.string.review_ui_could_not_load_registration_codes')))
      }
    } finally {
      if (this.requestGate.isCurrent(ticket)) { this.isLoading = false }
    }
  }

  private openGenerateDialog(): void {
    this.generateCount = '1'
    this.expiryDays = '30'
    this.selectedRoleId = this.getDefaultRoleId()
    this.showGenerateDialog = true
  }

  private closeGenerateDialog(): void {
    this.showGenerateDialog = false
  }

  private async generateCodes(): Promise<void> {
    if (this.isGenerating) {
      return
    }
    const count: number = Number(this.generateCount)
    if (!Number.isInteger(count) || count < 1 || count > 20) {
      this.showToast(this.text($r('app.string.review_ui_enter_a_valid_quantity')))
      return
    }
    const scope: RequestScope = AdminRequestScope.capture()
    this.isGenerating = true
    try {
      const result: AdminResult = await AdminService.generateRegistrationCodes(count, this.selectedRoleId, Number(this.expiryDays))
      if (!this.visible || !AdminRequestScope.isCurrent(scope)) {
        return
      }
      // Also refresh after an uncertain response: the last POST may already have succeeded.
      this.closeGenerateDialog()
      await this.refreshData()
      if (AdminRequestScope.isCurrent(scope)) {
        this.showToast(result.success ? this.text($r('app.string.review_ui_registration_codes_generated')) : result.message)
      }
    } finally {
      this.isGenerating = false
    }
  }

  private openDeleteDialog(code: RegistrationCode): void {
    this.deleteCodeId = code.id
    this.deleteCodeValue = code.code
  }

  private closeDeleteDialog(): void {
    this.deleteCodeId = 0
    this.deleteCodeValue = ''
  }

  private async deleteCode(): Promise<void> {
    if (this.isSubmitting) { return }
    const mutationScope: RequestScope = AdminRequestScope.capture()
    this.isSubmitting = true
    try {
      const result: AdminResult = await AdminService.deleteRegistrationCode(this.deleteCodeId)
      if (!AdminRequestScope.isCurrent(mutationScope)) { return }
      if (!result.success) {
        this.showToast(result.message)
        return
      }
      this.closeDeleteDialog()
      await this.refreshData()
      this.showToast(this.text($r('app.string.review_ui_registration_code_deleted')))
    } finally {
      this.isSubmitting = false
    }
  }

  private getRoleName(roleId: string): string {
    for (let i = 0; i < this.roleList.length; i++) {
      if (this.roleList[i].id === roleId) {
        return this.roleList[i].name
      }
    }
    return this.text($r('app.string.review_ui_unknown_role'))
  }

  private getDefaultRoleId(): string {
    for (let i = 0; i < this.roleList.length; i++) {
      if (this.roleList[i].isDefault) {
        return this.roleList[i].id
      }
    }
    return this.roleList.length > 0 ? this.roleList[0].id : ''
  }

  private showToast(message: string): void {
    try {
      this.toast.openToast({ message: message, duration: 3500 })
    } catch (err) {
      console.error('openToast failed')
    }
  }
}
