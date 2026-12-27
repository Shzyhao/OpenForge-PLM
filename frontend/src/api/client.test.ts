import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError, clearToken, download, get, post, put, saveToken, upload } from './client'

/** 统一响应体解析/错误传播/401 分流——API 层是所有页面的共同底座（R14 体检蓝本第一层）。 */
function jsonResponse(body: unknown, status = 200) {
  return {
    ok: status < 400,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as Response
}

afterEach(() => {
  vi.unstubAllGlobals()
  clearToken()
})

describe('api client', () => {
  it('code=0 时解包 data 返回', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ code: 0, message: 'ok', data: { id: 7 }, traceId: 't' })))
    await expect(get('/api/v1/things')).resolves.toEqual({ id: 7 })
  })

  it('code!=0 时抛 ApiError 携带后端消息与码', async () => {
    vi.stubGlobal('fetch', vi.fn(async () =>
      jsonResponse({ code: 2004, message: '无操作权限', data: null, traceId: 't' })))
    const err = await get('/api/v1/things').catch((e) => e)
    expect(err).toBeInstanceOf(ApiError)
    expect((err as ApiError).code).toBe(2004)
    expect((err as ApiError).message).toBe('无操作权限')
  })

  it('401+2001（会话失效）清除令牌并抛 2001', async () => {
    saveToken('stale-token')
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ code: 2001, message: '登录过期', data: null }, 401)))
    // client.ts 同步置 window.location.href='/login'（jsdom 导航未实现但不清 token 的副作用可断言）
    await expect(get('/api/v1/things')).rejects.toMatchObject({ code: 2001 })
    expect(localStorage.getItem('openforge_token')).toBeNull()
  })

  it('401+2002（凭证类错误）不清令牌、原样抛后端消息（2026-11-28 审查：登录/改密错误提示失效修复）', async () => {
    saveToken('valid-token')
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ code: 2002, message: '原密码不正确', data: null }, 401)))
    await expect(put('/api/v1/users/me/password', { oldPassword: 'x', newPassword: 'y' }))
      .rejects.toMatchObject({ code: 2002, message: '原密码不正确' })
    expect(localStorage.getItem('openforge_token')).toBe('valid-token')
  })

  it('非 JSON 错误体（网关默认页）抛友好提示而非英文解析错误', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 502, json: async () => { throw new Error('Unexpected token') }, text: async () => '<html>502</html>' } as unknown as Response)))
    await expect(get('/api/v1/things')).rejects.toMatchObject({ code: -1, message: '网关暂时不可用，请稍后重试' })
  })

  it('错误体缺 code 字段（网关默认 JSON 体）抛兜底提示而非空白', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ status: 500, error: 'Internal' }, 500)))
    await expect(get('/api/v1/things')).rejects.toMatchObject({ code: -1, message: '服务内部错误，请稍后重试' })
  })

  it('upload 成功解包 data', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ code: 0, message: 'ok', data: { id: 3 }, traceId: 't' }))
    vi.stubGlobal('fetch', fetchMock)
    await expect(upload('/api/v1/docs/1/files', new FormData())).resolves.toEqual({ id: 3 })
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(init.method).toBe('POST')
    // multipart 不手工设 Content-Type（浏览器自动带 boundary）
    expect((init.headers as Record<string, string>)['Content-Type']).toBeUndefined()
  })

  it('POST 携带 JSON 体与 Authorization 头', async () => {
    saveToken('token-1')
    const fetchMock = vi.fn(async () => jsonResponse({ code: 0, message: 'ok', data: null, traceId: 't' }))
    vi.stubGlobal('fetch', fetchMock)
    await post('/api/v1/things', { name: 'x' })
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('/api/v1/things')
    expect(init.method).toBe('POST')
    expect((init.headers as Record<string, string>)['Content-Type']).toBe('application/json')
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer token-1')
    expect(init.body).toBe(JSON.stringify({ name: 'x' }))
  })

  it('PUT 带 timeoutMs 时不走写类的缺省超时（30 秒），请求带调用方给的超时信号；与 POST 的可选超时同一个口径（知识库新建 / 编辑要调多次模型）', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ code: 0, message: 'ok', data: { id: 1 }, traceId: 't' }))
    vi.stubGlobal('fetch', fetchMock)
    // request 总会给请求补上一个信号：只看「有没有 signal」分不出「缺省的 30 秒」与「调用方给的」——盯缺省那个入口的参数
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout')
    try {
      await put('/api/v1/knowledge/items/1', { title: 'x' })
      expect(timeoutSpy, '不带 timeoutMs：写类缺省 30 秒').toHaveBeenNthCalledWith(1, 30_000)

      await put('/api/v1/knowledge/items/1', { title: 'x' }, { timeoutMs: 120_000 })
      expect(timeoutSpy, '带 timeoutMs：按调用方给的时长').toHaveBeenNthCalledWith(2, 120_000)
      expect(timeoutSpy).toHaveBeenCalledTimes(2)
      const [, init] = fetchMock.mock.calls[1] as unknown as [string, RequestInit]
      expect(init.method).toBe('PUT')
      expect(init.body).toBe(JSON.stringify({ title: 'x' }))
      expect(init.signal, '请求带上了调用方给的超时信号').toBeInstanceOf(AbortSignal)
    } finally {
      timeoutSpy.mockRestore()
    }
  })
})

describe('api client download', () => {
  function binaryResponse(overrides: Record<string, unknown>) {
    return {
      ok: true, status: 200,
      headers: { get: () => null },
      blob: async () => new Blob(['abc']),
      ...overrides,
    } as unknown as Response
  }

  it('成功：返回 blob 与 Content-Disposition 解析的文件名，携带令牌与超时信号', async () => {
    saveToken('token-1')
    const fetchMock = vi.fn(async () => binaryResponse({
      headers: { get: (k: string) => k === 'Content-Disposition' ? "attachment; filename*=UTF-8''%E6%8A%A5%E5%91%8A.pdf" : null },
    }))
    vi.stubGlobal('fetch', fetchMock)
    const result = await download('/api/v1/docs/1/files/2/download', 'fallback.pdf')
    expect(result.fileName).toBe('报告.pdf')
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer token-1')
    expect(init.signal).toBeDefined()
  })

  it('无 Content-Disposition 时用兜底文件名', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => binaryResponse({})))
    await expect(download('/api/v1/drawings/1/files/3/download', 'drawing-3')).resolves.toMatchObject({ fileName: 'drawing-3' })
  })

  it('401+2001（会话失效）：清令牌并抛 2001（2026-11-29 审查：原裸 fetch 只报下载失败且不登出）', async () => {
    saveToken('token-1')
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ code: 2001, message: '登录已过期', data: null, traceId: 't' }, 401)))
    await expect(download('/api/v1/docs/1/files/2/download', 'x')).rejects.toMatchObject({ code: 2001 })
    expect(localStorage.getItem('openforge_token')).toBeNull()
  })

  it('非 2xx：抛带状态提示的 ApiError', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => binaryResponse({ ok: false, status: 404 })))
    await expect(download('/api/v1/docs/1/files/9/download', 'x')).rejects.toMatchObject({ code: -1, message: '资源不存在' })
  })

  it('网络层异常：中文提示而非浏览器英文 TypeError（请求/上传/下载三处同口径）', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch') }))
    const downloadErr = await download('/x', 'y').catch((e) => e)
    expect(downloadErr).toBeInstanceOf(ApiError)
    expect((downloadErr as ApiError).message).toBe('网络异常，请检查连接后重试')
    const getErr = await get('/api/v1/things').catch((e) => e)
    expect((getErr as ApiError).message).toBe('网络异常，请检查连接后重试')
  })
})
