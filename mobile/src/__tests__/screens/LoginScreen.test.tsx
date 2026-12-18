import React from 'react';
import { Alert } from 'react-native';
import { fireEvent, render, waitFor } from '@testing-library/react-native';
import LoginScreen from '../../screens/LoginScreen';
import { authService } from '../../services/api';

jest.mock('../../services/api', () => ({
  authService: { login: jest.fn() },
}));

const { useNavigation } = require('@react-navigation/native');
const reset = jest.fn();
const login = jest.mocked(authService.login);
const wallet = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';
const signature = 'test-signature';

async function fillForm() {
  const form = await render(<LoginScreen />);
  await fireEvent.changeText(form.getByTestId('wallet-address-input'), wallet);
  await fireEvent.changeText(form.getByTestId('signature-input'), signature);
  return form;
}

describe('LoginScreen', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    useNavigation.mockReturnValue({ reset });
    login.mockReset().mockResolvedValue({ token: 'test-token' });
    jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('renders the wallet address and signature inputs', async () => {
    const { getByTestId } = await render(<LoginScreen />);
    expect(getByTestId('wallet-address-input')).toBeTruthy();
    expect(getByTestId('signature-input')).toBeTruthy();
  });

  it('renders the Connect wallet button', async () => {
    const { getByRole } = await render(<LoginScreen />);
    expect(getByRole('button', { name: 'Connect wallet' })).toBeTruthy();
  });

  it('disables submission when either field is empty', async () => {
    const { getByTestId } = await render(<LoginScreen />);
    expect(getByTestId('login-button')).toBeDisabled();
    await fireEvent.changeText(getByTestId('wallet-address-input'), wallet);
    expect(getByTestId('login-button')).toBeDisabled();
    await fireEvent.changeText(getByTestId('signature-input'), '   ');
    expect(getByTestId('login-button')).toBeDisabled();
    expect(login).not.toHaveBeenCalled();
  });

  it('enables submission when both fields are filled', async () => {
    const { getByTestId } = await fillForm();
    expect(getByTestId('login-button')).toBeEnabled();
  });

  it('calls authService.login with the entered wallet and signature', async () => {
    const { getByTestId } = await fillForm();
    await fireEvent.press(getByTestId('login-button'));
    expect(login).toHaveBeenCalledTimes(1);
    expect(login).toHaveBeenCalledWith(wallet, signature);
  });

  it('resets navigation to Main after a successful login', async () => {
    const { getByTestId } = await fillForm();
    await fireEvent.press(getByTestId('login-button'));
    await waitFor(() => expect(reset).toHaveBeenCalledWith({
      index: 0, routes: [{ name: 'Main' }],
    }));
  });

  it.each<[Record<string, string>, string]>([
    [{ error: 'Invalid signature' }, 'Invalid signature'],
    [{ message: 'Unknown wallet' }, 'Unknown wallet'],
    [{}, 'Login failed. Check your wallet address and signature.'],
  ])('shows the login failure for %j', async (data, message) => {
    login.mockRejectedValueOnce({ response: { data } });
    const { getByTestId, findByText } = await fillForm();
    await fireEvent.press(getByTestId('login-button'));
    expect(await findByText(message)).toBeTruthy();
    expect(Alert.alert).toHaveBeenCalledWith('Authentication failed', message);
    expect(reset).not.toHaveBeenCalled();
    expect(getByTestId('login-button')).toBeEnabled();
  });
});
