import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BeaconDownloads } from './BeaconDownloads';

const { downloadInfo } = vi.hoisted(() => ({ downloadInfo: vi.fn() }));
vi.mock('../../api/client', () => ({ beaconApi: { downloadInfo } }));

describe('Beacon downloads', () => {
  afterEach(cleanup);

  beforeEach(() => {
    downloadInfo.mockReset().mockResolvedValue({
      data: { releaseBaseUrl: 'https://downloads.example.test/robin/releases', serverVersion: 'v1.2.3' },
    });
  });

  it('links to the selected platform package and displays the server URL', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={client}><BeaconDownloads /></QueryClientProvider>);

    fireEvent.change(await screen.findByLabelText('Platform'), { target: { value: 'robin-beacon-windows-arm64.zip' } });
    expect(screen.getByRole('link', { name: 'Download Windows (ARM64)' })).toHaveAttribute(
      'href',
      'https://downloads.example.test/robin/releases/download/v1.2.3/robin-beacon-windows-arm64.zip',
    );
    expect(screen.getByRole('link', { name: 'SHA-256 checksums' })).toHaveAttribute(
      'href',
      'https://downloads.example.test/robin/releases/download/v1.2.3/SHA256SUMS.beacon',
    );
    expect(screen.getByText(window.location.origin)).toBeInTheDocument();
  });

  it('does not offer a guessed release when the server has no advertised version', async () => {
    downloadInfo.mockResolvedValue({
      data: { releaseBaseUrl: 'https://mirror.example.test/releases', serverVersion: null },
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={client}><BeaconDownloads /></QueryClientProvider>);

    expect(await screen.findByText(/has not advertised a Beacon release version/i)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Download/ })).not.toBeInTheDocument();
  });
});
