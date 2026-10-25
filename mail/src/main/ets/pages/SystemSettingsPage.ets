import { PromptAction } from '@kit.ArkUI'
import { HdsNavDestination, HdsNavDestinationTitleMode } from '@kit.UIDesignKit'
import { ScrollEffectType, hdsMaterial } from '@kit.UIDesignKit'
import Constants from '../common/Constants'
import { LengthMetrics } from '@kit.ArkUI'
import { ApiException } from '../common/HttpClient'
import { SystemSettings, SystemSettingsService } from '../common/SystemSettingsService'
import { EmptyState } from '../components/EmptyState'
import { AdminRequestGate, AdminRequestScope, AdminRequestTicket } from '../common/AdminRequestScope'
import { RequestScope } from '../common/RequestScope'

@Component
export struct SystemSettingsPage {
  private text(resource: Resource): string {
    try { return this.getUIContext().getHostContext()?.resourceManager.getStringSync(resource.id) ?? '' }
    catch (err) { return '' }
  }

  private scroller: Scroller = new Scroller()
  @StorageLink('authRole') authRole: string = 'user'
  @StorageLink('sessionRevision') @Watch('onSessionChanged') sessionRevision: number = 0
  @State siteTitle: string = ''
  @State registrationEnabled: boolean = true
  @State addEmailEnabled: boolean = true
  @State manyEmailEnabled: boolean = true
  @State isSaving: boolean = false
  @State isLoading: boolean = false
  @State loadReady: boolean = false
  private visible: boolean = false
  private requestGate: AdminRequestGate = new AdminRequestGate()
  private toast: PromptAction = this.getUIContext().getPromptAction()

  aboutToAppear(): void {
    this.visible = true
    this.loadSettings()
  }

  aboutToDisappear(): void {
    this.visible = false
    this.requestGate.cancel()
  }

  private onSessionChanged(): void {
    this.requestGate.cancel()
    this.loadReady = false
    this.siteTitle = ''
    this.loadSettings()
  }

  build() {
    HdsNavDestination() {
      if (this.authRole !== 'admin') {
        EmptyState({ icon: $r('sys.symbol.person'), message: this.text($r('app.string.review_ui_only_administrators_can_change_system_settings')) })
      } else {
        Stack({ alignContent: Alignment.TopStart }) {
          Scroll(this.scroller) {
          Column({ space: Constants.GAP_MEDIUM }) {
            Text(this.text($r('app.string.review_ui_system_settings')))
              .fontSize(Constants.FONT_SIZE_TITLE)
              .fontWeight(FontWeight.Bold)
              .fontColor($r('app.color.text_primary'))
              .width('100%')

            Text(this.text($r('app.string.review_ui_changes_are_saved_to_the_server_and_apply_to_login_and_alias_regi')))
              .fontSize(Constants.FONT_SIZE_COMMON)
              .fontColor($r('app.color.text_secondary'))
              .width('100%')

            if (!this.loadReady) {
              Button(this.isLoading ? $r('app.string.admin_loading') : $r('app.string.review_refresh'))
                .enabled(!this.isLoading)
                .onClick(() => { this.loadSettings() })
            }

            Column({ space: Constants.GAP_MEDIUM }) {
              Text(this.text($r('app.string.review_ui_site_title')))
                .fontSize(Constants.FONT_SIZE_SUBTITLE)
                .fontWeight(FontWeight.Medium)
                .fontColor($r('app.color.text_primary'))
                .width('100%')
              TextInput({ placeholder: this.text($r('app.string.review_ui_yunjianji')), text: this.siteTitle })
                .enabled(this.loadReady && !this.isSaving)
                .height(48)
                .fontColor($r('app.color.text_primary'))
                .placeholderColor($r('app.color.text_tertiary'))
                .backgroundColor($r('app.color.background'))
                .border({ width: 0.5, color: $r('app.color.divider') })
                .borderRadius(Constants.RADIUS_SMALL)
                .padding({ left: Constants.PADDING_INNER, right: Constants.PADDING_INNER })
                .onChange((value: string) => { this.siteTitle = value })

              Row() {
                Column() {
                  Text(this.text($r('app.string.review_ui_allow_registration')))
                    .fontSize(Constants.FONT_SIZE_SUBTITLE)
                    .fontWeight(FontWeight.Medium)
                    .fontColor($r('app.color.text_primary'))
                  Text(this.text($r('app.string.review_ui_when_off_registration_is_hidden_on_the_login_page')))
                    .fontSize(Constants.FONT_SIZE_SMALL)
                    .fontColor($r('app.color.text_secondary'))
                    .margin({ top: 4 })
                }
                .layoutWeight(1)
                .alignItems(HorizontalAlign.Start)
                Toggle({ type: ToggleType.Switch, isOn: this.registrationEnabled })
                  .enabled(this.loadReady && !this.isSaving)
                  .selectedColor($r('app.color.primary'))
                  .onChange((enabled: boolean) => { this.registrationEnabled = enabled })
              }
              .width('100%')

              Row() {
                Column() {
                  Text(this.text($r('app.string.review_ui_allow_aliases')))
                    .fontSize(Constants.FONT_SIZE_SUBTITLE)
                    .fontWeight(FontWeight.Medium)
                    .fontColor($r('app.color.text_primary'))
                  Text(this.text($r('app.string.review_ui_when_off_users_cannot_add_aliases')))
                    .fontSize(Constants.FONT_SIZE_SMALL)
                    .fontColor($r('app.color.text_secondary'))
                    .margin({ top: 4 })
                }
                .layoutWeight(1)
                .alignItems(HorizontalAlign.Start)
                Toggle({ type: ToggleType.Switch, isOn: this.addEmailEnabled })
                  .enabled(this.loadReady && !this.isSaving)
                  .selectedColor($r('app.color.primary'))
                  .onChange((enabled: boolean) => { this.addEmailEnabled = enabled })
              }
              .width('100%')

              Row() {
                Column() {
                  Text(this.text($r('app.string.review_ui_allow_multiple_aliases')))
                    .fontSize(Constants.FONT_SIZE_SUBTITLE)
                    .fontWeight(FontWeight.Medium)
                    .fontColor($r('app.color.text_primary'))
                  Text(this.text($r('app.string.review_ui_when_off_each_primary_mailbox_can_have_only_one_alias')))
                    .fontSize(Constants.FONT_SIZE_SMALL)
                    .fontColor($r('app.color.text_secondary'))
                    .margin({ top: 4 })
                }
                .layoutWeight(1)
                .alignItems(HorizontalAlign.Start)
                Toggle({ type: ToggleType.Switch, isOn: this.manyEmailEnabled })
                  .enabled(this.loadReady && !this.isSaving)
                  .selectedColor($r('app.color.primary'))
                  .onChange((enabled: boolean) => { this.manyEmailEnabled = enabled })
              }
              .width('100%')

              Button(this.isSaving ? this.text($r('app.string.review_ui_saving')) : this.text($r('app.string.review_ui_save_settings')), { type: ButtonType.Capsule, stateEffect: true })
                .width('100%')
                .height(48)
                .fontSize(Constants.FONT_SIZE_SUBTITLE)
                .fontWeight(FontWeight.Medium)
                .fontColor($r('sys.color.icon_on_primary'))
                .backgroundColor($r('app.color.primary'))
                .margin({ top: 8 })
                .enabled(this.loadReady && !this.isSaving)
                .onClick(() => { this.saveSettings() })
            }
            .width('100%')
            .padding(Constants.PADDING_EDGE)
            .backgroundColor($r('app.color.card'))
            .borderRadius(Constants.RADIUS_CARD)
            .shadow(Constants.SHADOW_CARD)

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
        }
        .width('100%')
        .height('100%')
      }
    }
    .titleBar({
      content: { title: { mainTitle: this.text($r('app.string.review_ui_system_settings')) } },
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

  private async loadSettings(): Promise<void> {
    if (!this.visible || this.authRole !== 'admin') { return }
    const ticket: AdminRequestTicket = this.requestGate.start()
    this.isLoading = true
    this.loadReady = false
    try {
      const settings: SystemSettings = await SystemSettingsService.getSettings()
      if (!this.requestGate.isCurrent(ticket)) { return }
      this.siteTitle = settings.siteTitle
      this.registrationEnabled = settings.registrationEnabled
      this.addEmailEnabled = settings.addEmailEnabled
      this.manyEmailEnabled = settings.manyEmailEnabled
      this.loadReady = true
    } catch (err) {
      if (!this.requestGate.isCurrent(ticket)) { return }
      if (err instanceof ApiException) {
        this.showToast(err.message)
      } else {
        this.showToast(this.text($r('app.string.review_ui_could_not_load_system_settings')))
      }
    } finally {
      if (this.requestGate.isCurrent(ticket)) { this.isLoading = false }
    }
  }

  private async saveSettings(): Promise<void> {
    if (this.isSaving || !this.loadReady) { return }
    const scope: RequestScope = AdminRequestScope.capture()
    const title: string = this.siteTitle.trim()
    if (title === '') {
      this.showToast(this.text($r('app.string.review_ui_site_title_is_required')))
      return
    }
    this.isSaving = true
    try {
      await SystemSettingsService.save(new SystemSettings(title, this.registrationEnabled, this.addEmailEnabled, this.manyEmailEnabled))
      if (!this.visible || !AdminRequestScope.isCurrent(scope)) { return }
      this.showToast(this.text($r('app.string.review_ui_system_settings_saved')))
    } catch (err) {
      if (!this.visible || !AdminRequestScope.isCurrent(scope)) { return }
      if (err instanceof ApiException) {
        this.showToast(err.message)
      } else {
        this.showToast(this.text($r('app.string.review_ui_could_not_save_system_settings')))
      }
    } finally {
      this.isSaving = false
    }
  }

  private showToast(message: string): void {
    try {
      this.toast.openToast({ message: message, duration: 1500 })
    } catch (err) {
      console.error('openToast failed')
    }
  }
}
