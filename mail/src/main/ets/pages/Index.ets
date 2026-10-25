import { hdsMaterial, HdsTabs, HdsTabsController } from "@kit.UIDesignKit"
import { HdsNavigation, IconStyleMode } from "@kit.UIDesignKit"
import { HdsNavigationTitleMode, ScrollEffectType } from "@kit.UIDesignKit"
import { LengthMetrics, SymbolGlyphModifier } from "@kit.ArkUI"

import { InboxPage } from "./InboxPage"
import { SentPage } from "./SentPage"
import { DraftsPage } from "./DraftsPage"
import { StarredPage } from "./StarredPage"
import { SettingsPage } from "./SettingsPage"
import { DetailPageContent } from "./DetailPage"
import { ComposePageContent, ComposeParams } from "./ComposePage"
import { MailDetailParams, MailItem } from '../common/MailModels'
import { MailNavigation } from '../common/MailNavigation'
import { MailService } from '../common/MailService'
import { MailDetailCache } from '../common/MailDetailCache'
import { NativeCapabilities } from '../common/NativeCapabilities'
import { SessionService } from '../common/SessionService'
import { PushService } from '../common/PushService'
import { PushOpenTarget } from '../common/PushModels'
import { AuthService } from "../common/AuthService"
import { AuthPage } from "./AuthPage"
import { AccountsPage } from "./AccountsPage"
import { SystemSettingsPage } from "./SystemSettingsPage"
import { UserManagementPage } from "./UserManagementPage"
import { GlobalMailPage } from "./GlobalMailPage"
import { RoleManagementPage } from "./RoleManagementPage"
import { AnalyticsPage } from "./AnalyticsPage"
import { RegistrationCodePage } from "./RegistrationCodePage"
import { HuaweiAccountManagementPage } from "./HuaweiAccountManagementPage"
import { InstanceManagementPage } from './InstanceManagementPage'
import { DiagnosticsPage } from './DiagnosticsPage'
import { NotFoundPage } from "./NotFoundPage"
import { SplashPage } from "./SplashPage"
import Constants from "../common/Constants"
import { AccountCenterSheetHost } from "../components/AccountCenterSheetHost"

@Entry
@Component
struct Index {
  private text(resource: Resource): string {
    try { return this.getUIContext().getHostContext()?.resourceManager.getStringSync(resource.id) ?? '' }
    catch (err) { return '' }
  }

  @State currentTab: number = 0
  @StorageLink('authToken') @Watch('onAuthChanged') authToken: string = ''
  @StorageLink('pushOpenRevision') @Watch('onPushOpenChanged') pushOpenRevision: number = 0
  @StorageLink('platformRevision') @Watch('onPushSessionChanged') platformRevision: number = 0
  @StorageLink('sessionRevision') @Watch('onPushSessionChanged') pushSessionRevision: number = 0
  @StorageLink('instanceRevision') @Watch('onInstanceChanged') instanceRevision: number = 0
  @StorageLink('safeAreaTopPx') safeAreaTopPx: number = 0
  @StorageLink('safeAreaBottomPx') safeAreaBottomPx: number = 0
  @StorageProp('currentBreakpoint') currentBreakpoint: string = 'sm'
  @State showSplash: boolean = true
  @State inboxSearchText: string = ''
  @State isInboxSearchFocused: boolean = false
  @State showAccountCenterSheet: boolean = false
  @State huaweiAvatarUrl: string = ''
  @State huaweiAvatarText: string = '华'
  private tabController: HdsTabsController = new HdsTabsController()
  private inboxSearchController: SearchController = new SearchController()
  private pathStack: NavPathStack = new NavPathStack()
  private inboxScroller: Scroller = new Scroller()
  private sentScroller: Scroller = new Scroller()
  private draftsScroller: Scroller = new Scroller()
  private starredScroller: Scroller = new Scroller()
  private settingsScroller: Scroller = new Scroller()
  private isHomePrepared: boolean = false
  private pushOpenSequence: number = 0

  aboutToAppear(): void {
    AppStorage.setOrCreate("appPathStack", this.pathStack)
    if (this.authToken !== '') {
      this.restoreSession()
    }
  }

  private async restoreSession(): Promise<void> {
    const result = await AuthService.refreshSession()
    if (result.success && this.authToken !== '') {
      this.prepareHome()
      this.openPushTarget()
    }
  }

  private prepareHome(): void {
    if (this.isHomePrepared) {
      return
    }
    this.isHomePrepared = true
    // Other folders remain lazy. Cached folders receive visibility separately from their lifetime.
  }

  build() {
    Stack() {
    if (this.authToken === '') {
      // Keep login and its diagnostics outside the mail-only parallel-view host.
      HdsNavigation(this.pathStack) {
        AuthPage({
          onAuthenticated: () => {
            this.pathStack.clear()
            this.currentTab = 0
            this.prepareHome()
            PushService.refresh()
            this.openPushTarget()
          }
        })
      }
      .id('cloudmail-auth-navigation')
      .navDestination(this.navDestinationBuilder)
      .hideTitleBar(true)
      .hideToolBar(true)
      .mode(NavigationMode.Stack)
      .width('100%')
      .height('100%')
    } else {
      HdsNavigation(this.pathStack) {
      Stack({ alignContent: Alignment.BottomEnd }) {
        HdsTabs({ controller: this.tabController, index: this.currentTab, barPosition: BarPosition.End }) {
          TabContent() {
            InboxPage({
              isVisible: this.currentTab === 0,
              scroller: this.inboxScroller,
              searchText: $inboxSearchText,
              topContentInset: this.getInboxTopContentInset()
            })
          }
            .tabBar(new BottomTabBarStyle({
              normal: new SymbolGlyphModifier($r("sys.symbol.envelope"))
                .renderingStrategy(SymbolRenderingStrategy.SINGLE)
                .fontColor([$r("sys.color.font_secondary")]),
              selected: new SymbolGlyphModifier($r("sys.symbol.envelope_fill"))
                .renderingStrategy(SymbolRenderingStrategy.SINGLE)
                .fontColor([$r("app.color.primary")])
            }, this.text($r('app.string.review_ui_inbox'))))

          TabContent() {
            SentPage({
              isVisible: this.currentTab === 1,
              scroller: this.sentScroller,
              topContentInset: this.getHomeTitleContentInset()
            })
          }
            .tabBar(new BottomTabBarStyle({
              normal: new SymbolGlyphModifier($r("sys.symbol.paperplane"))
                .renderingStrategy(SymbolRenderingStrategy.SINGLE)
                .fontColor([$r("sys.color.font_secondary")]),
              selected: new SymbolGlyphModifier($r("sys.symbol.paperplane_fill"))
                .renderingStrategy(SymbolRenderingStrategy.SINGLE)
                .fontColor([$r("app.color.primary")])
            }, this.text($r('app.string.review_ui_sent'))))

          TabContent() {
            DraftsPage({
              scroller: this.draftsScroller,
              topContentInset: this.getHomeTitleContentInset()
            })
          }
            .tabBar(new BottomTabBarStyle({
              normal: new SymbolGlyphModifier($r("sys.symbol.doc"))
                .renderingStrategy(SymbolRenderingStrategy.SINGLE)
                .fontColor([$r("sys.color.font_secondary")]),
              selected: new SymbolGlyphModifier($r("sys.symbol.doc"))
                .renderingStrategy(SymbolRenderingStrategy.SINGLE)
                .fontColor([$r("app.color.primary")])
            }, this.text($r('app.string.review_ui_drafts'))))

          TabContent() {
            StarredPage({
              isVisible: this.currentTab === 3,
              scroller: this.starredScroller,
              topContentInset: this.getHomeTitleContentInset()
            })
          }
            .tabBar(new BottomTabBarStyle({
              normal: new SymbolGlyphModifier($r("sys.symbol.star"))
                .renderingStrategy(SymbolRenderingStrategy.SINGLE)
                .fontColor([$r("sys.color.font_secondary")]),
              selected: new SymbolGlyphModifier($r("sys.symbol.star_fill"))
                .renderingStrategy(SymbolRenderingStrategy.SINGLE)
                .fontColor([$r("app.color.primary")])
            }, this.text($r('app.string.review_ui_starred'))))

          TabContent() {
            SettingsPage({
              scroller: this.settingsScroller,
              topContentInset: this.getHomeTitleContentInset(),
              onLogout: () => { this.logout() },
              onManageAccounts: () => { this.pathStack.pushPathByName('AccountsPage', undefined) },
              onSystemSettings: () => { this.pathStack.pushPathByName('SystemSettingsPage', undefined) },
              onManageUsers: () => { this.pathStack.pushPathByName('UserManagementPage', undefined) },
              onManageGlobalMails: () => { this.pathStack.pushPathByName('GlobalMailPage', undefined) },
              onManageRoles: () => { this.pathStack.pushPathByName('RoleManagementPage', undefined) },
              onOpenAnalytics: () => { this.pathStack.pushPathByName('AnalyticsPage', undefined) },
              onManageRegistrationCodes: () => { this.pathStack.pushPathByName('RegistrationCodePage', undefined) },
              onManageHuaweiAccounts: () => {
                this.pathStack.pushPathByName('HuaweiAccountManagementPage', undefined)
              },
              onOpenAccountCenter: () => { this.showAccountCenterSheet = true }
            })
          }
            .tabBar(new BottomTabBarStyle({
              normal: new SymbolGlyphModifier($r("sys.symbol.person"))
                .renderingStrategy(SymbolRenderingStrategy.SINGLE)
                .fontColor([$r("sys.color.font_secondary")]),
              selected: new SymbolGlyphModifier($r("sys.symbol.person_fill"))
                .renderingStrategy(SymbolRenderingStrategy.SINGLE)
                .fontColor([$r("app.color.primary")])
            }, this.text($r('app.string.review_ui_settings'))))
        }
        .scrollable(false)
        .barOverlap(true)
        .vertical(false)
        .barPosition(BarPosition.End)
        .barFloatingStyle({
          barBottomMargin: 28,
          adaptToHandedness: true,
          lightColor: $r("app.color.primary"),
          systemMaterialEffect: {
            materialType: hdsMaterial.MaterialType.IMMERSIVE,
            materialLevel: hdsMaterial.MaterialLevel.ADAPTIVE
          }
        })
        .onChange((index: number) => {
          this.changeTab(index)
          if (index === 4) {
            this.refreshUserIdentity()
          }
        })
        .width("100%")
        .height("100%")
        .id('home-tabs-' + this.instanceRevision.toString())

        Button({ type: ButtonType.Circle, stateEffect: true }) {
          SymbolGlyph($r("sys.symbol.square_and_pencil_fill"))
            .fontColor([$r("sys.color.icon_on_primary")])
            .fontSize($r("sys.float.Title_M"))
        }
        .backgroundColor($r("sys.color.background_emphasize"))
        .borderRadius("50%")
        .clip(true)
        .accessibilityText($r('app.string.review_compose'))
        .width(56)
        .aspectRatio(1)
        .margin({ right: 16, bottom: 108 })
        .onClick(() => {
          this.pathStack.pushPathByName("ComposePage", undefined)
        })
      }
      .width("100%")
      .height("100%")
      .padding({
        bottom: this.getUIContext().px2vp(this.safeAreaBottomPx)
      })
      .backgroundColor($r("app.color.background"))
    }
    .id('cloudmail-main-navigation')
    .navDestination(this.navDestinationBuilder)
    .titleBar({
      content: {
        title: { mainTitle: this.getCurrentTitle() },
        // Remove the title-bar extension itself on other tabs, not only its visible search content.
        bottomBuilder: this.currentTab === 0 ? {
          builder: (): void => this.TitleBottomBuilder()
        } : undefined,
        menu: {
          maxCount: this.currentTab < 4 ? 1 : 0,
          value: this.currentTab < 4 ? [{
            content: {
              label: this.text($r('app.string.review_ui_account_center')),
              icon: this.huaweiAvatarUrl === '' ? $r('sys.symbol.person') : this.huaweiAvatarUrl,
              type: IconStyleMode.LARGE,
              isEnabled: true,
              action: () => { this.showAccountCenterSheet = true }
            }
          }] : []
        }
      },
      avoidLayoutSafeArea: true,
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
          backgroundStyle: {
            maskExtraHeight: this.currentTab === 0 ? Constants.SEARCH_BLUR_MASK_EXTRA_HEIGHT : 0
          }
        },
        scrollEffectStyle: {
          backgroundStyle: {
            maskExtraHeight: this.currentTab === 0 ? Constants.SEARCH_BLUR_MASK_EXTRA_HEIGHT : 0
          }
        }
      }
    })
    .titleMode(HdsNavigationTitleMode.MINI)
    .hideBackButton(true)
    .bindToScrollable([
      this.inboxScroller,
      this.sentScroller,
      this.draftsScroller,
      this.starredScroller,
      this.settingsScroller
    ])
    .hideToolBar(true)
    .ignoreLayoutSafeArea([LayoutSafeAreaType.SYSTEM], [LayoutSafeAreaEdge.TOP])
      .width("100%")
      .height("100%")
      .backgroundColor($r("app.color.background"))
      .blur(this.showAccountCenterSheet ? 12 : 0)
    }

    if (this.authToken !== '') {
      AccountCenterSheetHost({
        isShown: $showAccountCenterSheet,
        onManageAccounts: () => {
          this.pathStack.pushPathByName('AccountsPage', undefined)
        },
        onManageInstances: () => {
          this.pathStack.pushPathByName('InstanceManagementPage', undefined)
        },
        onLogout: () => {
          this.logout()
        },
        onIdentityChanged: (avatarUrl: string, avatarText: string) => {
          this.huaweiAvatarUrl = avatarUrl
          this.huaweiAvatarText = avatarText
        }
      })

    }

    // 应用内闪屏覆盖层：蓝底 + 半屏大图标，淡出后移除
    if (this.showSplash) {
      SplashPage({
        onSplashFinished: () => {
          this.showSplash = false
          this.openPushTarget()
        }
      })
    }
    }
    .width("100%")
    .height("100%")
    .backgroundColor($r("app.color.background"))
  }

  private logout(): void {
    PushService.disableAll()
    try {
      AuthService.logout()
    } catch (err) {
      this.getUIContext().getPromptAction().showToast({ message: $r('app.string.logout_storage_failed') })
    }
    this.currentTab = 0
  }

  private onAuthChanged(): void {
    if (this.authToken !== '') { return }
    // A session can expire while its detail remains visible in the right pane.
    this.pathStack.clear()
    this.pushOpenSequence++
    this.currentTab = 0
    this.isHomePrepared = false
    this.showAccountCenterSheet = false
    this.inboxSearchText = ''
  }

  private changeTab(index: number): void {
    if (index !== this.currentTab) {
      // Never leave a stale inbox detail beside another folder/settings tab.
      this.pathStack.clear()
      this.pushOpenSequence++
    }
    this.currentTab = index
  }

  private onInstanceChanged(): void {
    this.currentTab = 0
    this.inboxSearchText = ''
    this.pathStack.clear()
    this.isHomePrepared = false
    this.prepareHome()
    PushService.refresh()
  }

  private onPushSessionChanged(): void {
    PushService.refresh()
  }

  private onPushOpenChanged(): void {
    this.openPushTarget()
  }

  private async openPushTarget(): Promise<void> {
    if (this.showSplash || this.authToken === '' || !this.isHomePrepared) { return }
    const target: PushOpenTarget | null = PushService.takeOpenTarget()
    if (target === null) { return }
    const currentOwner: string = (AppStorage.get('authEmail') as string | undefined) ?? ''
    const needsSwitch: boolean = !PushOpenTarget.matches(target, PushService.currentProfileId(),
      SessionService.getActiveInstanceId(), currentOwner)
    // Do not discard a compose form or a management editor just because a notification was tapped.
    if (this.pathStack.getAllPathName().includes('ComposePage') ||
      (needsSwitch && (this.pathStack.size() > 0 || this.showAccountCenterSheet))) {
      this.getUIContext().getPromptAction().showToast({ message: $r('app.string.review_push_finish_editing') })
      return
    }
    if (!PushService.activateOpenTarget(target)) {
      this.getUIContext().getPromptAction().showToast({ message: $r('app.string.push_open_other_account') })
      return
    }
    // Activation may change the session and clear the navigation stack. Capture after that change.
    const openSequence: number = ++this.pushOpenSequence
    const owner: string = (AppStorage.get('authEmail') as string | undefined) ?? ''
    const revision: number = (AppStorage.get('sessionRevision') as number | undefined) ?? 0
    const token: string = this.authToken
    if (!PushOpenTarget.matches(target, PushService.currentProfileId(), SessionService.getActiveInstanceId(), owner)) {
      this.getUIContext().getPromptAction().showToast({ message: $r('app.string.push_open_other_account') })
      return
    }
    if (target.openMode === 'inbox') {
      this.showAccountCenterSheet = false
      this.currentTab = 0
      this.pathStack.clear()
      this.inboxSearchText = ''
      const mailRevision: number = (AppStorage.get('mailRevision') as number | undefined) ?? 0
      AppStorage.set('mailRevision', mailRevision + 1)
      this.getUIContext().getPromptAction().showToast({ message: $r('app.string.push_open_inbox') })
      return
    }
    const stub: MailItem = new MailItem()
    stub.id = target.emailId
    stub.accountId = target.accountId
    stub.instanceId = target.instanceId
    stub.apiBaseUrl = SessionService.getApiBaseUrl()
    stub.ownerEmail = owner
    stub.detailLoaded = false
    try {
      // A notification has no authoritative read/star flags. Fetch the record instead of merging this stub into cache.
      MailDetailCache.selectScope(NativeCapabilities.sessionKey())
      MailDetailCache.remove(stub.id)
      const mail: MailItem = await MailService.loadDetail(stub)
      if (openSequence !== this.pushOpenSequence ||
        revision !== ((AppStorage.get('sessionRevision') as number | undefined) ?? 0) || token !== this.authToken ||
        !PushOpenTarget.matches(target, PushService.currentProfileId(), SessionService.getActiveInstanceId(), owner) ||
        mail.accountId !== target.accountId || mail.id !== target.emailId) { return }
      this.showAccountCenterSheet = false
      MailNavigation.openDetail(this.pathStack, new MailDetailParams(mail, [mail], 0))
    } catch (err) {
      this.getUIContext().getPromptAction().showToast({ message: $r('app.string.push_open_failed') })
    }
  }

  private async refreshUserIdentity(): Promise<void> {
    await AuthService.refreshSession()
  }

  private getCurrentTitle(): string {
    const titles: string[] = [this.text($r('app.string.review_ui_inbox')), this.text($r('app.string.review_ui_sent')), this.text($r('app.string.review_ui_drafts')), this.text($r('app.string.review_ui_starred')), this.text($r('app.string.review_ui_settings'))]
    return titles[this.currentTab]
  }

  private getHomeTitleContentInset(): number {
    return this.getUIContext().px2vp(this.safeAreaTopPx) + Constants.TITLE_BAR_HEIGHT_MINI
  }

  private getInboxTopContentInset(): number {
    return this.getUIContext().px2vp(this.safeAreaTopPx) + Constants.INBOX_TOP_CONTENT_INSET
  }

  @Builder
  private TitleBottomBuilder() {
    if (this.currentTab === 0) {
      Column() {
        Search({
          value: this.inboxSearchText,
          placeholder: this.text($r('app.string.review_ui_search_mail')),
          controller: this.inboxSearchController
        })
          .searchIcon({ src: $r('sys.media.ohos_ic_public_search_filled'), size: 20 })
          .cancelButton({
            style: CancelButtonStyle.INPUT,
            icon: { size: 18, color: $r('app.color.text_tertiary'), src: '' }
          })
          .placeholderColor($r('app.color.text_tertiary'))
          .fontColor($r('app.color.text_primary'))
          .backgroundColor(Color.Transparent)
          .border({
            width: this.isInboxSearchFocused ? 1 : 0.5,
            color: this.isInboxSearchFocused ? $r('app.color.primary') : $r('app.color.divider')
          })
          .borderRadius(Constants.RADIUS_BUTTON)
          .height(48)
          .margin({
            left: Constants.PADDING_EDGE,
            right: Constants.PADDING_EDGE,
            top: 4,
            bottom: 8
          })
          .animation({ duration: Constants.DURATION_NORMAL, curve: Curve.EaseOut })
          .onChange((value: string) => {
            this.inboxSearchText = value
          })
          .onFocus(() => {
            this.isInboxSearchFocused = true
          })
          .onBlur(() => {
            this.isInboxSearchFocused = false
          })
      }
      .width('100%')
      .height(Constants.SEARCH_TITLE_BAR_HEIGHT)
    }
  }

  @Builder
  navDestinationBuilder(name: string, param: Object) {
    if (name === "DetailPage") {
      DetailPageContent({ emailData: param as MailDetailParams })
    } else if (name === "ComposePage") {
      if (param instanceof ComposeParams) {
        ComposePageContent({ composeParams: param })
      } else {
        ComposePageContent()
      }
    } else if (name === 'AccountsPage') {
      AccountsPage()
    } else if (name === 'DiagnosticsPage') {
      DiagnosticsPage()
    } else if (name === 'SystemSettingsPage') {
      SystemSettingsPage()
    } else if (name === 'UserManagementPage') {
      UserManagementPage()
    } else if (name === 'GlobalMailPage') {
      GlobalMailPage()
    } else if (name === 'RoleManagementPage') {
      RoleManagementPage()
    } else if (name === 'AnalyticsPage') {
      AnalyticsPage()
    } else if (name === 'RegistrationCodePage') {
      RegistrationCodePage()
    } else if (name === 'HuaweiAccountManagementPage') {
      HuaweiAccountManagementPage()
    } else if (name === 'InstanceManagementPage') {
      InstanceManagementPage({
        onInstanceSwitched: () => {
          this.onInstanceChanged()
        }
      })
    } else {
      NotFoundPage()
    }
  }
}
