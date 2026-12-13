import { useCallback, useEffect, useRef, useState } from 'react'
import { fetchCredentials, type Credential } from '../api/connector'
import { usePerm } from '../perm/PermContext'

/** 下拉一次取多少条 = 服务端单页上限：凭据再多，靠输入关键字缩小范围 */
const PICKER_PAGE_SIZE = 200

/**
 * 凭据下拉的远程搜索（连接器配置面板用）。凭据库列表是服务端分页的，下拉不能再吃页面的「前 N 条」——
 * 否则排在后面的凭据在建连接器时选不到。这里按关键字取列表接口的第一页；表单里已引用的凭据
 * 单独按编码取一次，保证它有标签（不在当前搜索结果里也不退化成裸编码）。
 *
 * 搜索不加防抖、每敲一个字就发请求（先发的慢响应由序号守卫丢掉）：一次搜索在途期间不给可选项——
 * rc-select 在搜索词变化时把首项设为激活项，在途期间还摆着旧选项的话，「敲完立刻回车」选中的是
 * 旧列表的第一条。防抖越长，回车落进这个空窗的概率越大。
 */
export function useCredentialOptions() {
  const canView = usePerm().hasPerm('conn:view')
  /** 最近一次搜索结果的第一页 */
  const [page, setPage] = useState<Credential[]>([])
  /** 见过的凭据（按编码）——只为给表单里已引用的值配标签。用 Map：编码是用户数据，
   *  拿它当普通对象的键会撞上原型上的名字（如 constructor） */
  const [known, setKnown] = useState(() => new Map<string, Credential>())
  const knownRef = useRef(known)
  /** 表单当前引用的凭据编码：下拉选项里必须留着它们 */
  const [selected, setSelected] = useState<string[]>([])
  /** 一次搜索在途：从键入那一刻起，到对应响应落地 */
  const [searching, setSearching] = useState(false)
  /** 最近一次搜索失败（失败即清空结果，不把上一次的结果冒充成这次的匹配项） */
  const [failed, setFailed] = useState(false)
  /** 列表不可用：无 conn:view 权限、接口被拒，或一条凭据都没有 */
  const [unavailable, setUnavailable] = useState(false)
  const seq = useRef(0)
  const fetching = useRef(new Set<string>())

  const addKnown = useCallback((list: Credential[]) => {
    const current = knownRef.current
    if (!list.some((c) => !current.has(c.credCode))) return
    const next = new Map(current)
    for (const c of list) {
      if (!next.has(c.credCode)) next.set(c.credCode, c)
    }
    knownRef.current = next
    setKnown(next)
  }, [])

  const load = useCallback(async (keyword: string) => {
    if (!canView) {
      setUnavailable(true)
      return
    }
    const mine = ++seq.current
    setSearching(true)
    setFailed(false)
    try {
      const result = await fetchCredentials(1, PICKER_PAGE_SIZE, keyword || undefined)
      if (mine !== seq.current) return   // 只采纳最后一次请求
      setPage(result.list)
      addKnown(result.list)
      setUnavailable(!keyword && result.total === 0)
    } catch {
      if (mine !== seq.current) return
      setPage([])
      setFailed(true)
      setUnavailable(!keyword)
    } finally {
      if (mine === seq.current) setSearching(false)
    }
  }, [addKnown, canView])

  // 挂载取首页（不带关键字）；卸载后迟到的响应不再落地
  useEffect(() => { void load('') }, [load])
  useEffect(() => () => { seq.current++ }, [])

  const search = useCallback((keyword: string) => { void load(keyword.trim()) }, [load])

  /** 表单引用了某个凭据：它的选项要一直在（不在已知范围里就按编码取一次）。 */
  const ensure = useCallback((code: string | undefined) => {
    if (!code) return
    setSelected((s) => (s.includes(code) ? s : [...s, code]))
    if (!canView || knownRef.current.has(code) || fetching.current.has(code)) return
    fetching.current.add(code)
    fetchCredentials(1, PICKER_PAGE_SIZE, code)
      .then((r) => addKnown(r.list.filter((c) => c.credCode === code)))
      .catch(() => undefined)
      .finally(() => fetching.current.delete(code))
  }, [addKnown, canView])

  /** 某一类凭据的下拉选项：当前搜索结果 ∪ 表单已引用的凭据。fits 由调用方按认证类型筛。
   *  搜索在途时不给可选项（见文件头）。 */
  const optionsFor = useCallback((fits: (c: Credential) => boolean) => {
    if (searching) return []
    const seen = new Set<string>()
    const out: Array<{ value: string; label: string }> = []
    for (const c of [...page, ...selected.map((code) => known.get(code))]) {
      if (!c || seen.has(c.credCode) || !fits(c)) continue
      seen.add(c.credCode)
      out.push({ value: c.credCode, label: `${c.credName}（${c.credCode}）` })
    }
    return out
  }, [known, page, searching, selected])

  return { optionsFor, search, searching, failed, unavailable, ensure }
}
