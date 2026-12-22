import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import AddressBook from '../AddressBook'
import {
  loadRecipients,
  saveRecipients,
  clearRecipients,
  recipientsKey,
  LEGACY_RECIPIENTS_KEY,
} from '../../utils/recipientStorage'

const WALLET = 'G' + 'A'.repeat(55)
const VALID_ADDRESS = 'G' + 'B'.repeat(55)

const savedRecipient = {
  id: 1,
  name: 'Ada Lovelace',
  address: VALID_ADDRESS,
  country: 'Nigeria',
  memo: 'Monthly allowance',
}

describe('AddressBook', () => {
  beforeEach(() => {
    localStorage.clear()
    vi.restoreAllMocks()
  })

  it('renders the address book with an add button', () => {
    render(<AddressBook onSelectRecipient={vi.fn()} walletAddress={WALLET} />)

    expect(screen.getByText('Saved Recipients')).toBeInTheDocument()
    expect(screen.getByTestId('add-recipient-btn')).toBeInTheDocument()
  })

  it('shows the empty state when there are no recipients', () => {
    render(<AddressBook onSelectRecipient={vi.fn()} walletAddress={WALLET} />)

    expect(
      screen.getByText('No saved recipients. Add one to get started!')
    ).toBeInTheDocument()
  })

  it('prompts to connect a wallet when no wallet is connected', () => {
    render(<AddressBook onSelectRecipient={vi.fn()} walletAddress={null} />)

    expect(screen.getByTestId('address-book-no-wallet')).toBeInTheDocument()
  })

  it('opens the add form and validates empty name and invalid address', () => {
    render(<AddressBook onSelectRecipient={vi.fn()} walletAddress={WALLET} />)

    fireEvent.click(screen.getByTestId('add-recipient-btn'))
    expect(screen.getByTestId('recipient-name-input')).toBeInTheDocument()

    // Empty name
    fireEvent.click(screen.getByTestId('save-recipient-btn'))
    expect(screen.getByText('Name is required')).toBeInTheDocument()

    // Invalid address
    fireEvent.change(screen.getByTestId('recipient-name-input'), {
      target: { value: 'Ada Lovelace' },
    })
    fireEvent.change(screen.getByTestId('recipient-address-input'), {
      target: { value: 'not-a-stellar-address' },
    })
    fireEvent.click(screen.getByTestId('save-recipient-btn'))
    expect(screen.getByText('Invalid Stellar address')).toBeInTheDocument()

    // Missing country
    fireEvent.change(screen.getByTestId('recipient-address-input'), {
      target: { value: VALID_ADDRESS },
    })
    fireEvent.click(screen.getByTestId('save-recipient-btn'))
    expect(screen.getByText('Country is required')).toBeInTheDocument()
  })

  it('displays a saved recipient from localStorage', () => {
    localStorage.setItem(recipientsKey(WALLET), JSON.stringify([savedRecipient]))

    render(<AddressBook onSelectRecipient={vi.fn()} walletAddress={WALLET} />)

    expect(screen.getByText('Ada Lovelace')).toBeInTheDocument()
    expect(screen.getByText('Nigeria')).toBeInTheDocument()
    expect(screen.getByText('Memo: Monthly allowance')).toBeInTheDocument()
  })

  it('saves a new recipient and selects it', () => {
    const onSelectRecipient = vi.fn()
    render(<AddressBook onSelectRecipient={onSelectRecipient} walletAddress={WALLET} />)

    fireEvent.click(screen.getByTestId('add-recipient-btn'))
    fireEvent.change(screen.getByTestId('recipient-name-input'), {
      target: { value: 'Grace Hopper' },
    })
    fireEvent.change(screen.getByTestId('recipient-address-input'), {
      target: { value: VALID_ADDRESS },
    })
    fireEvent.change(screen.getByTestId('recipient-country-input'), {
      target: { value: 'Ghana' },
    })
    fireEvent.click(screen.getByTestId('save-recipient-btn'))

    expect(screen.getByText('Grace Hopper')).toBeInTheDocument()
    const stored = JSON.parse(localStorage.getItem(recipientsKey(WALLET)))
    expect(stored).toHaveLength(1)
    expect(stored[0].name).toBe('Grace Hopper')

    fireEvent.click(screen.getByTestId(`select-recipient-${stored[0].id}`))
    expect(onSelectRecipient).toHaveBeenCalledWith({
      name: 'Grace Hopper',
      address: VALID_ADDRESS,
      country: 'Ghana',
      memo: '',
    })
  })

  it('edits and deletes a saved recipient', () => {
    localStorage.setItem(recipientsKey(WALLET), JSON.stringify([savedRecipient]))

    render(<AddressBook onSelectRecipient={vi.fn()} walletAddress={WALLET} />)

    fireEvent.click(screen.getByTestId('edit-recipient-1'))
    fireEvent.change(screen.getByTestId('recipient-name-input'), {
      target: { value: 'Ada Byron' },
    })
    fireEvent.click(screen.getByTestId('save-recipient-btn'))
    expect(screen.getByText('Ada Byron')).toBeInTheDocument()

    fireEvent.click(screen.getByTestId('delete-recipient-1'))
    expect(
      screen.getByText('No saved recipients. Add one to get started!')
    ).toBeInTheDocument()
  })

  it('cancels the add form', () => {
    render(<AddressBook onSelectRecipient={vi.fn()} walletAddress={WALLET} />)

    fireEvent.click(screen.getByTestId('add-recipient-btn'))
    fireEvent.click(screen.getByText('Cancel'))
    expect(screen.queryByTestId('recipient-name-input')).not.toBeInTheDocument()
  })

  it('shows an error when storage is blocked', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked')
    })

    render(<AddressBook onSelectRecipient={vi.fn()} walletAddress={WALLET} />)

    expect(
      screen.getByText('Saved recipients are unavailable (browser storage is blocked).')
    ).toBeInTheDocument()
  })
})

describe('recipientStorage', () => {
  beforeEach(() => {
    localStorage.clear()
    vi.restoreAllMocks()
  })

  it('returns empty recipients when no wallet is provided', () => {
    expect(loadRecipients(null)).toEqual({ recipients: [], ok: true })
  })

  it('saves and loads recipients scoped to a wallet', () => {
    expect(saveRecipients(WALLET, [savedRecipient])).toBe(true)
    expect(loadRecipients(WALLET)).toEqual({ recipients: [savedRecipient], ok: true })
  })

  it('migrates legacy unscoped recipients to the wallet key', () => {
    localStorage.setItem(LEGACY_RECIPIENTS_KEY, JSON.stringify([savedRecipient]))

    expect(loadRecipients(WALLET)).toEqual({ recipients: [savedRecipient], ok: true })
    expect(localStorage.getItem(LEGACY_RECIPIENTS_KEY)).toBeNull()
    expect(localStorage.getItem(recipientsKey(WALLET))).not.toBeNull()
  })

  it('drops malformed entries and handles invalid JSON', () => {
    localStorage.setItem(recipientsKey(WALLET), JSON.stringify([{ id: 1 }, savedRecipient]))
    expect(loadRecipients(WALLET).recipients).toEqual([savedRecipient])

    localStorage.setItem(recipientsKey(WALLET), 'not json')
    expect(loadRecipients(WALLET)).toEqual({ recipients: [], ok: true })
  })

  it('reports ok: false when storage throws', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked')
    })
    expect(loadRecipients(WALLET)).toEqual({ recipients: [], ok: false })
  })

  it('returns false when saving without a wallet or with blocked storage', () => {
    expect(saveRecipients(null, [savedRecipient])).toBe(false)

    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota')
    })
    expect(saveRecipients(WALLET, [savedRecipient])).toBe(false)
  })

  it('clears recipients for a single wallet or all wallets', () => {
    saveRecipients(WALLET, [savedRecipient])
    saveRecipients('GOTHER', [savedRecipient])

    clearRecipients(WALLET)
    expect(localStorage.getItem(recipientsKey(WALLET))).toBeNull()
    expect(localStorage.getItem(recipientsKey('GOTHER'))).not.toBeNull()

    clearRecipients()
    expect(localStorage.getItem(recipientsKey('GOTHER'))).toBeNull()
  })
})
