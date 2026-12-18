import React from 'react';
import { render } from '@testing-library/react-native';
import OfflineBanner from '../../components/OfflineBanner';
import * as offlineCache from '../../services/offlineCache';

describe('OfflineBanner', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('imports the OfflineBanner component successfully', () => {
    expect(typeof OfflineBanner).toBe('function');
  });

  it('exports useNetworkStatus from offlineCache', () => {
    expect(typeof offlineCache.useNetworkStatus).toBe('function');
  });

  it('uses useNetworkStatus to show the offline message', async () => {
    const status = jest.spyOn(offlineCache, 'useNetworkStatus').mockReturnValue({
      isOffline: true, isReconnecting: false,
    });
    const { getByText } = await render(<OfflineBanner />);
    expect(status).toHaveBeenCalled();
    expect(getByText("You're offline — showing cached data")).toBeTruthy();
  });

  it('shows the reconnecting message while the connection recovers', async () => {
    jest.spyOn(offlineCache, 'useNetworkStatus').mockReturnValue({
      isOffline: false, isReconnecting: true,
    });
    const { getByText } = await render(<OfflineBanner />);
    expect(getByText('Reconnecting…')).toBeTruthy();
  });

  it('hides the banner when online', async () => {
    jest.spyOn(offlineCache, 'useNetworkStatus').mockReturnValue({
      isOffline: false, isReconnecting: false,
    });
    const { queryByText } = await render(<OfflineBanner />);
    expect(queryByText(/offline|reconnecting/i)).toBeNull();
  });
});
