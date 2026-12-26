import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { RspamdRulesPage } from './RspamdRules';

const { getRules, updateRules } = vi.hoisted(() => ({ getRules: vi.fn(), updateRules: vi.fn() }));

vi.mock('../api/client', () => ({
  ApiError: class ApiError extends Error {},
  rspamdApi: { getRules, updateRules, previewRules: vi.fn() },
}));

vi.mock('../context/ServiceContext', () => ({
  useServices: () => ({ selectedRspamdService: { serviceId: 'rspamd-1', name: 'Rspamd', serviceType: 'rspamd' } }),
}));

vi.mock('../components/fleet/PageServiceSelector', () => ({
  PageServiceSelector: () => <div data-testid="selector" />,
}));

describe('RspamdRulesPage', () => {
  beforeEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('offers no save when the stored rules cannot be loaded', async () => {
    getRules.mockRejectedValue(new Error('offline'));
    render(<RspamdRulesPage />);

    expect(await screen.findByText('Failed to load Rspamd rules')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByText('Failed to load Rspamd rules')).toBeInTheDocument();
    expect(getRules).toHaveBeenCalledTimes(2);
    expect(updateRules).not.toHaveBeenCalled();
  });
});
