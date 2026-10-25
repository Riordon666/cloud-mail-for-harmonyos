import { pasteboard } from '@kit.BasicServicesKit'
import { HdsNavDestination, HdsNavDestinationTitleMode, IconStyleMode, ScrollEffectType, hdsMaterial } from '@kit.UIDesignKit'
import { LengthMetrics } from '@kit.ArkUI'
import { NextSectionFocusModifier } from '../common/Api26UiModifiers'
import Constants from '../common/Constants'
import { DateTimeUtils } from '../common/DateTimeUtils'
import { DiagnosticEntry, DiagnosticStage, DiagnosticStore } from '../common/DiagnosticStore'
import { DiagnosticEnvironment, DiagnosticEnvironmentSnapshot } from '../common/DiagnosticEnvironment'
import { DiagnosticEnvironmentSection, DiagnosticErrorItem, DiagnosticPrivacyNotice } from '../components/DiagnosticSections'

@Component
export struct DiagnosticsPage {
  @State environment: DiagnosticEnvironmentSnapshot = new DiagnosticEnvironmentSnapshot()
  @State entries: DiagnosticEntry[] = []
  @State report: string = ''
  @State copying: boolean = false
  @State copySucceeded: boolean = false
  @State status: string = ''
  private scroller: Scroller = new Scroller()

  aboutToAppear(): void { this.refreshReport() }

  private text(resource: Resource): string {
    try {
      return this.getUIContext().getHostContext()?.resourceManager.getStringSync(resource.id) ?? ''
    } catch (err) { return '' }
  }

  private refreshReport(): void {
    // UI sections and clipboard export share the same isolated snapshot.
    this.environment = DiagnosticEnvironment.capture()
    this.entries = DiagnosticStore.snapshot()
    const events: string = DiagnosticStore.report(this.entries)
    this.report = DiagnosticEnvironment.report(this.environment) + '\n\n' + this.text($r('app.string.diagnostics_scope')) +
      '\n\n' + (events === '' ? this.text($r('app.string.diagnostics_empty')) : events)
    this.status = ''
    this.copySucceeded = false
  }

  private clearRecords(): void {
    DiagnosticStore.clear()
    this.refreshReport()
    this.status = this.text($r('app.string.diagnostics_cleared'))
  }

  private async copyReport(): Promise<void> {
    if (this.copying) { return }
    this.copying = true
    this.copySucceeded = false
    try {
      // Copy exactly the snapshot inspectable in the sections, not new/background data.
      const data: pasteboard.PasteData = pasteboard.createData(pasteboard.MIMETYPE_TEXT_PLAIN, this.report)
      await pasteboard.getSystemPasteboard().setData(data)
      this.copySucceeded = true
      this.status = this.text($r('app.string.diagnostics_copied'))
    } catch (err) {
      const code: string = DiagnosticStore.error(DiagnosticStage.DIAGNOSTICS, err)
      this.status = this.text($r('app.string.diagnostics_copy_failed')) + ' [' + code + ']'
    } finally {
      this.copying = false
    }
    // Feedback failures must never misreport a successful clipboard write as a copy failure.
    try {
      this.getUIContext().getPromptAction().showToast({ message: this.status, duration: 3000, bottom: 120 })
    } catch (err) { /* The button state and inline result remain visible if a Toast is unavailable. */ }
  }

  build() {
    HdsNavDestination() {
      Column() {
        Scroll(this.scroller) {
          Column({ space: 16 }) {
            DiagnosticPrivacyNotice()
            Divider().color($r('app.color.divider'))
            DiagnosticEnvironmentSection({ environment: this.environment })
            Divider().color($r('app.color.divider'))
            this.ErrorRecords()
          }
          .width('100%')
          .alignItems(HorizontalAlign.Start)
          .padding({ left: Constants.PADDING_EDGE, right: Constants.PADDING_EDGE, top: 0, bottom: 16 })
        }
        .layoutWeight(1)
        .width('100%')
        .align(Alignment.TopStart)
        // Let scrolled rows draw beneath the native title's gradient material, as on other pages.
        .clip(false)
        .scrollBar(BarState.Off)
        .edgeEffect(EdgeEffect.Spring)
        this.ReportActions()
      }
      .width('100%')
      .height('100%')
      .alignItems(HorizontalAlign.Start)
    }
    .titleBar({
      content: {
        title: { mainTitle: this.text($r('app.string.diagnostics_title')) },
        backIcon: {
          label: this.text($r('app.string.diagnostics_back')),
          icon: $r('sys.symbol.chevron_backward'),
          type: IconStyleMode.SMALL,
        },
        menu: {
          maxCount: 1,
          value: [{ content: {
            label: this.text($r('app.string.diagnostics_refresh')),
            icon: $r('sys.symbol.arrow_clockwise'),
            type: IconStyleMode.SMALL,
            isEnabled: !this.copying,
            action: () => { this.refreshReport() }
          } }]
        }
      },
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
    .titleMode(HdsNavDestinationTitleMode.MINI)
    .hideBackButton(false)
    .hideToolBar(true)
    .bindToScrollable([this.scroller])
    .width('100%')
    .height('100%')
    .backgroundColor($r('app.color.background'))
    // Keep the bottom system safe area; do not draw actions over the gesture indicator.
    .ignoreLayoutSafeArea([LayoutSafeAreaType.SYSTEM], [LayoutSafeAreaEdge.TOP])
  }

  @Builder
  private ErrorRecords() {
    Column() {
      Row({ space: 8 }) {
        Text($r('app.string.diagnostics_records'))
          .fontSize(Constants.FONT_SIZE_SUBTITLE)
          .fontWeight(FontWeight.Medium)
          .fontColor($r('app.color.text_primary'))
        Text(this.entries.length.toString())
          .fontSize(Constants.FONT_SIZE_COMMON)
          .fontColor($r('app.color.text_secondary'))
        Blank()
        Button($r('app.string.diagnostics_clear'), { buttonStyle: ButtonStyleMode.TEXTUAL })
          .fontSize(Constants.FONT_SIZE_COMMON)
          .enabled(!this.copying && this.entries.length > 0)
          .constraintSize({ minHeight: 48 })
          .onClick(() => { this.clearRecords() })
      }.width('100%')
      Text($r('app.string.diagnostics_records_hint'))
        .attributeModifier(new NextSectionFocusModifier('diagnostic-error-records'))
        .fontSize(Constants.FONT_SIZE_SMALL)
        .fontColor($r('app.color.text_secondary'))
        .margin({ bottom: 8 })
      Column() {
        if (this.entries.length === 0) {
          Text($r('app.string.diagnostics_empty'))
            .fontSize(Constants.FONT_SIZE_COMMON)
            .fontColor($r('app.color.text_secondary'))
            .width('100%')
            .padding({ top: 16, bottom: 16 })
        } else {
          ForEach(this.entries, (entry: DiagnosticEntry) => {
            DiagnosticErrorItem({ entry: entry })
            Divider().color($r('app.color.divider'))
          }, (entry: DiagnosticEntry): string => entry.id)
        }
      }.width('100%').alignItems(HorizontalAlign.Start).id('diagnostic-error-records')
    }
    .width('100%')
    .alignItems(HorizontalAlign.Start)
  }

  @Builder
  private ReportActions() {
    Column({ space: 8 }) {
      if (this.status !== '') {
        Text(this.status)
          .fontSize(Constants.FONT_SIZE_SMALL)
          .fontColor($r('app.color.text_secondary'))
          .width('100%')
      }
      Text($r('app.string.diagnostics_snapshot_time', DateTimeUtils.formatDiagnosticTime(this.environment.captured)))
        .fontSize(Constants.FONT_SIZE_SMALL)
        .fontColor($r('app.color.text_secondary'))
        .width('100%')
      Button(this.copySucceeded ? $r('app.string.diagnostics_copied_short') : $r('app.string.diagnostics_copy'))
        .width('100%')
        .constraintSize({ minHeight: 48 })
        .enabled(!this.copying)
        .onClick(() => { this.copyReport() })
    }
    .width('100%')
    .alignItems(HorizontalAlign.Start)
    .padding({
      left: Constants.PADDING_EDGE, right: Constants.PADDING_EDGE, top: 8,
      bottom: 16
    })
    .backgroundColor($r('app.color.background'))
  }
}
