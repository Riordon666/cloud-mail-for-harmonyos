import Constants from '../common/Constants'
import { DiagnosticEntry, DiagnosticRetryOutcome } from '../common/DiagnosticStore'
import { DateTimeUtils } from '../common/DateTimeUtils'
import { DiagnosticEnvironmentSnapshot } from '../common/DiagnosticEnvironment'

@Component
export struct DiagnosticFieldRow {
  label: Resource = $r('app.string.diagnostics_detail')
  value: string = ''
  stacked: boolean = false

  build() {
    if (this.stacked) {
      Column({ space: 4 }) {
        Text(this.label)
          .fontSize(Constants.FONT_SIZE_SMALL)
          .fontColor($r('app.color.text_secondary'))
        Text(this.value || $r('app.string.diagnostics_unavailable'))
          .fontSize(Constants.FONT_SIZE_COMMON)
          .fontColor($r('app.color.text_primary'))
          .wordBreak(WordBreak.BREAK_ALL)
          .width('100%')
          .textAlign(TextAlign.Start)
      }
      .width('100%')
      .alignItems(HorizontalAlign.Start)
      .padding({ top: 8, bottom: 8 })
    } else {
      Row({ space: 12 }) {
        Text(this.label)
          .fontSize(Constants.FONT_SIZE_COMMON)
          .fontColor($r('app.color.text_secondary'))
          .width('30%')
        Text(this.value || $r('app.string.diagnostics_unavailable'))
          .fontSize(Constants.FONT_SIZE_COMMON)
          .fontColor($r('app.color.text_primary'))
          .wordBreak(WordBreak.BREAK_ALL)
          .layoutWeight(1)
          .textAlign(TextAlign.Start)
      }
      .width('100%')
      .alignItems(VerticalAlign.Top)
      .padding({ top: 8, bottom: 8 })
    }
  }
}

@Component
export struct DiagnosticPrivacyNotice {
  @State expanded: boolean = false

  build() {
    Column({ space: 4 }) {
      Text($r('app.string.diagnostics_intro'))
        .fontSize(Constants.FONT_SIZE_COMMON)
        .fontColor($r('app.color.text_secondary'))
        .width('100%')
        .textAlign(TextAlign.Start)
      Button({ type: ButtonType.Normal, buttonStyle: ButtonStyleMode.TEXTUAL }) {
        Row({ space: 6 }) {
          Text($r('app.string.diagnostics_privacy_title')).fontSize(Constants.FONT_SIZE_COMMON)
          SymbolGlyph(this.expanded ? $r('sys.symbol.chevron_up') : $r('sys.symbol.chevron_down'))
            .fontSize(Constants.FONT_SIZE_SMALL)
            .fontColor([$r('app.color.text_link')])
        }
      }
      .fontColor($r('app.color.text_link'))
      .padding({ left: 0, right: 8 })
      .constraintSize({ minHeight: 48 })
      .onClick(() => { this.expanded = !this.expanded })
      if (this.expanded) {
        Text($r('app.string.diagnostics_privacy'))
          .fontSize(Constants.FONT_SIZE_SMALL)
          .fontColor($r('app.color.text_secondary'))
          .width('100%')
          .textAlign(TextAlign.Start)
      }
    }
    .width('100%')
    .alignItems(HorizontalAlign.Start)
  }
}

@Component
export struct DiagnosticEnvironmentSection {
  @Prop environment: DiagnosticEnvironmentSnapshot = new DiagnosticEnvironmentSnapshot()
  @State identityExpanded: boolean = false

  build() {
    Column() {
      Text($r('app.string.diagnostics_environment'))
        .fontSize(Constants.FONT_SIZE_SUBTITLE)
        .fontWeight(FontWeight.Medium)
        .fontColor($r('app.color.text_primary'))
        .margin({ bottom: 8 })
      DiagnosticFieldRow({ label: $r('app.string.diagnostics_version'), value: this.environment.version })
      DiagnosticFieldRow({ label: $r('app.string.diagnostics_system'), value: this.environment.system })
      DiagnosticFieldRow({ label: $r('app.string.diagnostics_api'), value: this.environment.api })
      DiagnosticFieldRow({ label: $r('app.string.diagnostics_device'), value: this.environment.device })
      DiagnosticFieldRow({ label: $r('app.string.diagnostics_package'), value: this.environment.app })
      Button({ type: ButtonType.Normal, buttonStyle: ButtonStyleMode.TEXTUAL }) {
        Row({ space: 8 }) {
          Text($r('app.string.diagnostics_identity'))
            .fontSize(Constants.FONT_SIZE_COMMON)
            .layoutWeight(1)
            .textAlign(TextAlign.Start)
          SymbolGlyph(this.identityExpanded ? $r('sys.symbol.chevron_up') : $r('sys.symbol.chevron_down'))
            .fontSize(Constants.FONT_SIZE_SMALL)
            .fontColor([$r('app.color.text_link')])
        }.width('100%')
      }
      .width('100%')
      .fontColor($r('app.color.text_link'))
      .padding(0)
      .constraintSize({ minHeight: 48 })
      .onClick(() => { this.identityExpanded = !this.identityExpanded })
      if (this.identityExpanded) {
        Text($r('app.string.diagnostics_identity_hint'))
          .fontSize(Constants.FONT_SIZE_SMALL)
          .fontColor($r('app.color.text_secondary'))
        DiagnosticFieldRow({ label: $r('app.string.diagnostics_app_id'), value: this.environment.appIdentifier })
        DiagnosticFieldRow({ label: $r('app.string.diagnostics_client_id'), value: this.environment.clientId })
        DiagnosticFieldRow({ label: $r('app.string.diagnostics_fingerprint'), value: this.environment.fingerprint, stacked: true })
      }
    }
    .width('100%')
    .alignItems(HorizontalAlign.Start)
  }
}

@Component
export struct DiagnosticErrorItem {
  @Prop entry: DiagnosticEntry = new DiagnosticEntry()

  private retryLabel(): Resource {
    if (this.entry.retryOutcome === DiagnosticRetryOutcome.RECOVERED) { return $r('app.string.diagnostics_retry_recovered') }
    if (this.entry.retryOutcome === DiagnosticRetryOutcome.FAILED) { return $r('app.string.diagnostics_retry_failed') }
    if (this.entry.retryOutcome === DiagnosticRetryOutcome.CANCELLED) { return $r('app.string.diagnostics_retry_cancelled') }
    return $r('app.string.diagnostics_retry_pending')
  }

  build() {
    Column({ space: 4 }) {
      Text(this.entry.code)
        .fontSize(Constants.FONT_SIZE_COMMON)
        .fontWeight(FontWeight.Medium)
        .fontColor($r('app.color.text_primary'))
        .wordBreak(WordBreak.BREAK_ALL)
        .width('100%')
      Text(DateTimeUtils.formatDiagnosticTime(this.entry.time))
        .fontSize(Constants.FONT_SIZE_SMALL)
        .fontColor($r('app.color.text_secondary'))
      if (this.entry.request !== '') {
        DiagnosticFieldRow({ label: $r('app.string.diagnostics_request'), value: this.entry.request, stacked: true })
      }
      if (this.entry.httpStatus !== 0) {
        DiagnosticFieldRow({ label: $r('app.string.diagnostics_http'), value: this.entry.httpStatus.toString() })
      }
      if (this.entry.nativeCode !== 0) {
        DiagnosticFieldRow({ label: $r('app.string.diagnostics_sdk'), value: this.entry.nativeCode.toString() })
      }
      if (this.entry.elapsedMs >= 0) {
        DiagnosticFieldRow({ label: $r('app.string.diagnostics_elapsed'), value: this.entry.elapsedMs.toString() + ' ms' })
      }
      if (this.entry.attempt > 0) {
        DiagnosticFieldRow({ label: $r('app.string.diagnostics_attempt'), value: this.entry.attempt.toString() })
      }
      if (this.entry.retryOutcome !== DiagnosticRetryOutcome.NONE) {
        Text(this.retryLabel())
          .fontSize(Constants.FONT_SIZE_COMMON)
          .fontWeight(FontWeight.Medium)
          .fontColor($r('app.color.text_primary'))
          .width('100%')
          .textAlign(TextAlign.Start)
      }
      if (this.entry.detail !== '') {
        DiagnosticFieldRow({ label: $r('app.string.diagnostics_detail'), value: this.entry.detail, stacked: true })
      }
      DiagnosticFieldRow({ label: $r('app.string.diagnostics_record_id'), value: this.entry.id })
    }
    .width('100%')
    .alignItems(HorizontalAlign.Start)
    .padding({ top: 16, bottom: 12 })
  }
}
