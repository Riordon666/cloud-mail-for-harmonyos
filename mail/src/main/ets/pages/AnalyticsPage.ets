import { HdsNavDestination, HdsNavDestinationTitleMode } from '@kit.UIDesignKit'
import Constants from '../common/Constants'
import { LengthMetrics } from '@kit.ArkUI'
import { ScrollEffectType, hdsMaterial } from '@kit.UIDesignKit'
import { AdminAnalytics, AdminService, AdminStats, TrendItem } from '../common/AdminService'
import { EmptyState } from '../components/EmptyState'
import { i18n } from '@kit.LocalizationKit'
import { AdminRequestGate, AdminRequestTicket } from '../common/AdminRequestScope'
import { DateTimeUtils } from '../common/DateTimeUtils'

@Component
export struct AnalyticsPage {
  private text(resource: Resource): string {
    try { return this.getUIContext().getHostContext()?.resourceManager.getStringSync(resource.id) ?? '' }
    catch (err) { return '' }
  }

  private scroller: Scroller = new Scroller()
  @StorageLink('authRole') authRole: string = 'user'
  @StorageLink('adminUserRevision') @Watch('onDataChanged') userRevision: number = 0
  @StorageLink('adminMailRevision') @Watch('onDataChanged') mailRevision: number = 0
  @StorageLink('sessionRevision') @Watch('onSessionChanged') sessionRevision: number = 0
  @State stats: AdminStats = new AdminStats(0, 0, 0, '0 B')
  @State trendItems: TrendItem[] = []
  @State isLoading: boolean = false
  @State hasData: boolean = false
  @State loadFailed: boolean = false
  @State updatedAt: string = ''
  @State timeZone: string = ''
  private visible: boolean = false
  private requestGate: AdminRequestGate = new AdminRequestGate()

  aboutToAppear(): void {
    this.visible = true
    AdminService.initialize()
    this.refreshData()
  }

  aboutToDisappear(): void {
    this.visible = false
    this.requestGate.cancel()
  }

  private onSessionChanged(): void {
    this.requestGate.cancel()
    this.hasData = false
    this.updatedAt = ''
    this.trendItems = []
    this.refreshData()
  }

  private onDataChanged(): void {
    this.refreshData()
  }

  build() {
    HdsNavDestination() {
      if (this.authRole !== 'admin') {
        EmptyState({ icon: $r('sys.symbol.externaldrive'), message: this.text($r('app.string.review_ui_only_administrators_can_view_analytics')) })
      } else {
        Scroll(this.scroller) {
          Column({ space: Constants.GAP_MEDIUM }) {
            Text(this.text($r('app.string.review_ui_analytics')))
              .fontSize(Constants.FONT_SIZE_TITLE)
              .fontWeight(FontWeight.Bold)
              .fontColor($r('app.color.text_primary'))
              .width('100%')
            Text($r('app.string.review_analytics_zone', this.timeZone))
              .fontSize(Constants.FONT_SIZE_COMMON)
              .fontColor($r('app.color.text_secondary'))
              .width('100%')

            if (this.isLoading) {
              Text($r('app.string.admin_loading')).fontColor($r('app.color.text_secondary'))
            }
            if (this.loadFailed) {
              Text(this.hasData ? $r('app.string.review_analytics_stale') : $r('app.string.review_analytics_failed'))
                .fontColor($r('app.color.danger'))
                .width('100%')
            }
            Button($r('app.string.review_refresh'))
              .enabled(!this.isLoading)
              .onClick(() => { this.refreshData() })
            if (this.hasData) {
            Text($r('app.string.review_updated_at', DateTimeUtils.formatDiagnosticTime(this.updatedAt)))
              .fontSize(Constants.FONT_SIZE_SMALL)
              .fontColor($r('app.color.text_secondary'))
              .width('100%')
            Row({ space: Constants.GAP_SMALL }) {
              this.StatCard(this.text($r('app.string.review_ui_total_users')), this.stats.totalUsers.toString(), $r('sys.symbol.person'))
              this.StatCard(this.text($r('app.string.review_ui_total_messages')), this.stats.totalEmails.toString(), $r('sys.symbol.envelope'))
            }
            .width('100%')
            Row({ space: Constants.GAP_SMALL }) {
              this.StatCard(this.text($r('app.string.review_ui_sent_today')), this.stats.activeToday.toString(), $r('sys.symbol.paperplane'))
              this.StatCard(this.text($r('app.string.review_ui_storage_used')), this.text($r('app.string.review_not_provided')), $r('sys.symbol.externaldrive'))
            }
            .width('100%')

            Column({ space: Constants.GAP_SMALL }) {
              Text(this.text($r('app.string.review_ui_last_7_days')))
                .fontSize(Constants.FONT_SIZE_SUBTITLE)
                .fontWeight(FontWeight.Bold)
                .fontColor($r('app.color.text_primary'))
                .width('100%')
              Row() {
                Text(this.text($r('app.string.review_ui_date')))
                  .layoutWeight(1)
                  .fontSize(Constants.FONT_SIZE_SMALL)
                  .fontColor($r('app.color.text_tertiary'))
                Text(this.text($r('app.string.review_ui_users')))
                  .width(72)
                  .fontSize(Constants.FONT_SIZE_SMALL)
                  .fontColor($r('app.color.text_tertiary'))
                  .textAlign(TextAlign.End)
                Text(this.text($r('app.string.review_ui_mail')))
                  .width(72)
                  .fontSize(Constants.FONT_SIZE_SMALL)
                  .fontColor($r('app.color.text_tertiary'))
                  .textAlign(TextAlign.End)
              }
              .width('100%')
              .padding({ bottom: 6 })
              ForEach(this.trendItems, (item: TrendItem) => {
                this.TrendRow(item)
              }, (item: TrendItem): string => item.date)
            }
            .width('100%')
            .padding(Constants.PADDING_CARD)
            .backgroundColor($r('app.color.card'))
            .borderRadius(Constants.RADIUS_CARD)
            .shadow(Constants.SHADOW_CARD)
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
      }
    }
    .titleBar({
      content: { title: { mainTitle: this.text($r('app.string.review_ui_analytics')) } },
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
  private StatCard(title: string, value: string, icon: Resource) {
    Column() {
      Row() {
        Text(title)
          .fontSize(Constants.FONT_SIZE_SMALL)
          .fontColor($r('app.color.text_secondary'))
          .layoutWeight(1)
        SymbolGlyph(icon)
          .fontSize(Constants.SIZE_ICON_SMALL)
          .fontColor([$r('app.color.primary')])
      }
      .width('100%')
      Text(value)
        .fontSize(24)
        .fontWeight(FontWeight.Bold)
        .fontColor($r('app.color.text_primary'))
        .width('100%')
        .margin({ top: 12 })
    }
    .layoutWeight(1)
    .padding(Constants.PADDING_CARD)
    .backgroundColor($r('app.color.card'))
    .borderRadius(Constants.RADIUS_CARD)
    .shadow(Constants.SHADOW_CARD)
  }

  @Builder
  private TrendRow(item: TrendItem) {
    Row() {
      Text(item.date)
        .layoutWeight(1)
        .fontSize(Constants.FONT_SIZE_COMMON)
        .fontColor($r('app.color.text_primary'))
      Text(item.users.toString())
        .width(72)
        .fontSize(Constants.FONT_SIZE_COMMON)
        .fontColor($r('app.color.primary'))
        .textAlign(TextAlign.End)
      Text(item.emails.toString())
        .width(72)
        .fontSize(Constants.FONT_SIZE_COMMON)
        .fontColor($r('app.color.text_primary'))
        .textAlign(TextAlign.End)
    }
    .width('100%')
    .padding({ top: 10, bottom: 10 })
    .border({ width: { bottom: 0.5 }, color: $r('app.color.divider') })
  }

  private async refreshData(): Promise<void> {
    if (!this.visible || this.authRole !== 'admin') { return }
    const ticket: AdminRequestTicket = this.requestGate.start()
    this.isLoading = true
    this.loadFailed = false
    try {
      this.timeZone = i18n.getTimeZone().getID()
      const analytics: AdminAnalytics = await AdminService.getAnalytics(this.timeZone)
      if (!this.requestGate.isCurrent(ticket)) { return }
      this.stats = analytics.stats
      this.trendItems = analytics.trend
      this.hasData = true
      this.updatedAt = new Date().toISOString()
    } catch (err) {
      if (this.requestGate.isCurrent(ticket)) { this.loadFailed = true }
    } finally {
      if (this.requestGate.isCurrent(ticket)) { this.isLoading = false }
    }
  }
}
