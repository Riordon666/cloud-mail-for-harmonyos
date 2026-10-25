// Public, static documentation only. No credentials, analytics or active scripts.
export function webhookGuide(): Response {
  return new Response(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Cloud Mail 接入云笺集通知</title>
<style>body{font:16px/1.8 system-ui,sans-serif;color:#17212e;background:#f3f6fa;margin:0}main{max-width:800px;margin:32px auto;padding:28px;background:white;border-radius:16px}h1{font-size:28px;line-height:1.4}h2{font-size:21px;margin-top:32px}code{background:#eef2f7;padding:3px 6px;overflow-wrap:anywhere}table{border-collapse:collapse;width:100%}td,th{text-align:left;padding:12px;border-bottom:1px solid #dce3eb}aside{border-left:4px solid #df9b20;background:#fff9eb;padding:14px}a{color:#0962b8}@media(max-width:600px){main{margin:0;padding:20px;border-radius:0}}</style></head><body><main>
<h1>Cloud Mail 接入云笺集邮件通知</h1>
<p>管理员配置一次 Webhook，收信时即可唤醒云笺集检查已授权邮箱。无需提供管理员密码或华为私钥；未配置 Webhook 的兼容实例仍可使用用户授权的定时代查。</p>
<h2>一、领取实例专用密钥</h2>
<p>向云笺集平台维护者提供实例 HTTPS 地址，确认已登记启用，领取该实例专用接入密钥。不同实例不得共用，密钥不要写入公开教程、截图或 URL。</p>
<h2>二、填写系统设置</h2>
<p>打开 <strong>系统设置 → 邮件推送 → Webhook</strong>：</p>
<table><tr><th>项目</th><th>内容</th></tr><tr><td>请求地址</td><td><code>https://control.riordon.xyz/v1/push/webhook</code></td></tr>
<tr><td>密钥</td><td>原样粘贴该实例专用密钥，不加 <code>Bearer </code>，不可留空</td></tr><tr><td>重试次数</td><td>建议 2</td></tr><tr><td>开关</td><td>启用，并点击保存</td></tr></table>
<p>原版 Cloud Mail 把密钥原样放入 Authorization 请求头。接口仅接受 POST，浏览器直接打开显示“仅支持 POST”是正常的。</p>
<aside>已有其他 Webhook 时不要直接覆盖，原界面只支持一个地址。不要随意改“转发规则”，它也可能影响 Telegram 和第三方邮箱转发；按规则转发时，需要让目标收件地址命中现有规则。</aside>
<h2>三、让用户开启并测试</h2>
<ol><li>安装云笺集 1.3.0 或更高版本，登录并绑定该实例。</li><li>在个人设置中，为需要通知的每个邮箱分别开启新邮件通知，并允许系统通知。第三方实例的邮箱需分别明确同意云端代查，不会因开启一个邮箱而自动授权其他邮箱。</li><li>从外部邮箱发送一封新邮件，检查后台通知。默认显示发件人与主题，也可隐藏预览。</li></ol>
<p>云笺集 1.3.0 支持多个邮箱独立接收通知。切换实例或邮箱查看邮件，不会关闭其他已授权邮箱的通知。关闭某个邮箱的通知、退出该邮箱或解除绑定，只停止对应订阅；退出全部账号会停止全部订阅。再次开启通知需要重新授权。1.2.3 等旧版本仍按单邮箱通知工作。</p>
<p>Webhook 到达后立即触发检查，不必等待下一轮定时检查；不承诺固定秒数送达。网络、服务负载、源实例和手机通知权限都可能造成延迟。原版 Webhook 未覆盖的收信路径或丢失事件由定时检查兜底，通常约一分钟检查一次，忙时会延迟。第三方通知可能打开收件箱。</p>
<h2>数据范围，请管理员特别留意</h2>
<aside><strong>原版 Cloud Mail 会把正文、主题、识别到的验证码等字段发送到 Webhook 地址。</strong>本接收端不读取、解析、保存或记录请求体，但这些字段仍经过网络传输。请评估并告知这一范围；不接受时可不启用 Webhook，继续使用授权代查，或修改源端仅发送空对象作为唤醒信号。</aside>
<p>接收端只按密钥确定实例，不信任请求体里的收件人，也不访问未授权邮箱。用户分别明确授权后，中心加密托管需要云端代查的各邮箱会话，用普通用户接口核对身份并检查新信；不需要管理员 API 权限。关闭对应邮箱通知或解绑后清理该订阅凭据，令牌失效即停止该邮箱代查。离线时的云端撤销会在恢复联网后重试。</p>
<p>为通知短期保存限长发件人与主题，有效期为 24 小时，过期后不再用于推送，并由后台定期清理；后台清理可能存在延迟。不保存正文、附件或独立验证码字段。主题本身可能敏感，可关闭预览。</p>
<h2>常见问题</h2>
<ul><li>200 / accepted：唤醒已接收，不代表手机已经收到。</li><li>401：密钥错误、附加了 Bearer、已轮换，或实例停用/地址变化。</li><li>405：请使用 POST。</li><li>429：请求过于频繁，稍后重试；定时代查仍可兜底。</li><li>不提醒：检查目标邮箱对应实例的 Webhook 开关和转发规则、该邮箱通知开关、代查授权、源实例登录状态、系统通知权限。首次启用不补发历史邮件。</li></ul>
<p>密钥泄露时联系平台维护者轮换；旧密钥立即失效。<code>mail.riordon.xyz</code> 已通过私有收信事件接入，无需重复配置，也不需修改现有 Telegram 设置。</p>
<footer><small>云笺集 · Webhook 接入说明 · 1.3.0</small></footer></main></body></html>`, {
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, max-age=300',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
      'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' }
  })
}
