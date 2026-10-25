import { http } from '@kit.NetworkKit'
import { fileIo } from '@kit.CoreFileKit'

// Streaming bounds memory to a received chunk. The selected destination is only
// touched after a complete successful download, never for a partial response.
export class AttachmentDownloadTask {
  static readonly MAX_BYTES: number = 100 * 1024 * 1024
  private static sequence: number = 0
  private request: http.HttpRequest | null = null
  private rejectTask: ((reason: Error) => void) | null = null
  private cancelled: boolean = false
  private tempPath: string = ''

  cancel(): void {
    this.cancelled = true
    if (this.rejectTask !== null) { this.rejectTask(new Error('DOWNLOAD_CANCELLED')) }
    this.stopRequest()
  }

  isCancelled(): boolean { return this.cancelled }

  async download(context: Context, url: string, onProgress: (received: number, total: number) => void): Promise<string> {
    if (this.cancelled) { throw new Error('DOWNLOAD_CANCELLED') }
    this.tempPath = context.cacheDir + '/mail-download-' + Date.now().toString() + '-' +
      (AttachmentDownloadTask.sequence++).toString() + '.tmp'
    const file: fileIo.File = await fileIo.open(this.tempPath, fileIo.OpenMode.CREATE | fileIo.OpenMode.WRITE_ONLY | fileIo.OpenMode.TRUNC)
    let complete: boolean = false
    try {
      if (this.cancelled) { throw new Error('DOWNLOAD_CANCELLED') }
      const request: http.HttpRequest = http.createHttp()
      this.request = request
      let received: number = 0
      let total: number = 0
      let lastProgress: number = 0
      await new Promise<void>((resolve, reject) => {
        this.rejectTask = reject
        let ended: boolean = false
        let accepted: boolean = false
        const finish = (): void => { if (ended && accepted) { resolve() } }
        request.on('dataReceive', (chunk: ArrayBuffer): void => {
          if (this.cancelled || this.request !== request) { return }
          try {
            if (received + chunk.byteLength > AttachmentDownloadTask.MAX_BYTES) { throw new Error('DOWNLOAD_TOO_LARGE') }
            let offset: number = 0
            while (offset < chunk.byteLength) {
              const written: number = fileIo.writeSync(file.fd, chunk.slice(offset))
              if (written <= 0) { throw new Error('DOWNLOAD_WRITE_FAILED') }
              offset += written
            }
            received += chunk.byteLength
            if (Date.now() - lastProgress >= 100) {
              lastProgress = Date.now()
              onProgress(received, total)
            }
          } catch (err) {
            reject(new Error(err instanceof Error ? err.message : 'DOWNLOAD_WRITE_FAILED'))
            this.stopRequest()
          }
        })
        request.on('dataReceiveProgress', (progress: http.DataReceiveProgressInfo): void => {
          total = progress.totalSize
          if (total > AttachmentDownloadTask.MAX_BYTES) {
            reject(new Error('DOWNLOAD_TOO_LARGE'))
            this.stopRequest()
          }
        })
        request.on('dataEnd', (): void => { ended = true; finish() })
        request.requestInStream(url, { method: http.RequestMethod.GET, usingCache: false,
          connectTimeout: 10000, readTimeout: 120000 }).then((status: number): void => {
          if (status < 200 || status >= 300) { reject(new Error('DOWNLOAD_HTTP_FAILED')); this.stopRequest(); return }
          accepted = true
          finish()
        }).catch((err: Error): void => { reject(err) })
      })
      if (this.cancelled) { throw new Error('DOWNLOAD_CANCELLED') }
      await fileIo.fsync(file.fd)
      if (this.cancelled) { throw new Error('DOWNLOAD_CANCELLED') }
      onProgress(received, received)
      complete = true
      return this.tempPath
    } finally {
      this.rejectTask = null
      this.stopRequest()
      fileIo.closeSync(file)
      if (!complete) { this.cleanup() }
    }
  }

  cleanup(): void {
    if (this.tempPath !== '') {
      try { if (fileIo.accessSync(this.tempPath)) { fileIo.unlinkSync(this.tempPath) } } catch (err) { /* cache cleanup can retry later */ }
      this.tempPath = ''
    }
  }

  private stopRequest(): void {
    if (this.request !== null) {
      const request: http.HttpRequest = this.request
      this.request = null
      request.destroy()
    }
  }
}
