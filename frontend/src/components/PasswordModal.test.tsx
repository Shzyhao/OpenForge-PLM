import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import PasswordModal from './PasswordModal'
import { getPasswordStatus, getToken, saveToken } from '../api/client'

// 改密后服务端吊销旧令牌并换发新令牌（2026-11-29 五域审查：停用/改密后的旧 JWT 即时失效）
vi.mock('../api/user', () => ({
  changeMyPassword: vi.fn(async () => ({
    accessToken: 'new-token', tokenType: 'Bearer', expiresInSeconds: 7200, passwordStatus: 'OK', daysToExpiry: null,
  })),
}))

beforeEach(() => {
  vi.clearAllMocks()
  localStorage.clear()
})

function fill(oldPassword: string, newPassword: string, confirm: string) {
  fireEvent.change(screen.getByLabelText('当前密码'), { target: { value: oldPassword } })
  fireEvent.change(screen.getByLabelText('新密码'), { target: { value: newPassword } })
  fireEvent.change(screen.getByLabelText('确认新密码'), { target: { value: confirm } })
}

describe('PasswordModal', () => {
  it('主动改密成功：保存服务端换发的新令牌并回调 onSuccess（旧令牌已被吊销，否则下一次请求即 401）', async () => {
    saveToken('old-token', 'EXPIRING_SOON')
    const onSuccess = vi.fn()
    render(<PasswordModal open mode="VOLUNTARY" onSuccess={onSuccess} />)
    fill('Old12345', 'NewPass123', 'NewPass123')
    fireEvent.click(screen.getByRole('button', { name: /^确\s*认\s*修\s*改$/ }))

    await waitFor(() => expect(onSuccess).toHaveBeenCalled())
    const { changeMyPassword } = await import('../api/user')
    expect(changeMyPassword).toHaveBeenCalledWith('Old12345', 'NewPass123')
    expect(getToken()).toBe('new-token')
    expect(getPasswordStatus()).toBe('OK')
  })

  it('两次输入不一致：不发请求', async () => {
    const { changeMyPassword } = await import('../api/user')
    render(<PasswordModal open mode="VOLUNTARY" />)
    fill('Old12345', 'NewPass123', 'NewPass124')
    fireEvent.click(screen.getByRole('button', { name: /^确\s*认\s*修\s*改$/ }))
    expect(await screen.findByText('两次输入的新密码不一致')).toBeInTheDocument()
    expect(changeMyPassword).not.toHaveBeenCalled()
  })
})
