import { http } from '@kit.NetworkKit'
import { deviceInfo } from '@kit.BasicServicesKit'

export class HttpRequestPolicy {
  static canReconnect(sdkCode: number): boolean {
    // Transport failures only: never replay a rejected authentication/business request.
    return sdkCode === 2300028 || sdkCode === 2300016 || sdkCode === 2300007 ||
      sdkCode === 2300052 || sdkCode === 2300056
  }

  static options(method: http.RequestMethod, body: string, token: string,
    reconnect: boolean = false): http.HttpRequestOptions {
    const headers: Record<string, string> = { 'Accept': 'application/json' }
    if (token !== '') { headers['Authorization'] = token }
    if (body !== '') { headers['Content-Type'] = 'application/json' }
    const options: http.HttpRequestOptions = {
      method: method, expectDataType: http.HttpDataType.STRING, usingCache: false,
      connectTimeout: 10000, readTimeout: 20000, header: headers
    }
    if (body !== '') { options.extraData = body }
    if (reconnect) { options.usingProtocol = http.HttpProtocol.HTTP1_1 }
    if (deviceInfo.apiAvailable('26.0.0')) {
      // Limit stale pooled connections. A failed GET retries once with a fresh connection.
      options.reuseConnections = !reconnect
      options.inactivityMs = 30000
      // API 26 separates the request body from URL query parameters.
      if (body !== '') {
        options.body = body
        options.extraData = undefined
      }
    }
    // Keep system proxy, DNS and certificate validation; do not bypass network/security policy.
    return options
  }
}
