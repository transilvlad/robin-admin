import { cleanup, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { BotsConfigForm } from './BotsConfigForm';

describe('BotsConfigForm', () => {
  beforeEach(() => {
    cleanup();
  });

  it('shows endpoint settings for report bots only', () => {
    render(
      <BotsConfigForm
        config={{
          bots: [
            { botName: 'tlsrpt', addressPattern: '^tls@', allowedIps: [], allowedTokens: [], endpoint: 'https://r.example.net' },
            { botName: 'session', addressPattern: '^s@', allowedIps: [], allowedTokens: [] },
          ],
        }}
        onChange={() => undefined}
      />,
    );

    expect(screen.getAllByText('Endpoint URL')).toHaveLength(1);
    expect(screen.getByDisplayValue('https://r.example.net')).toBeInTheDocument();
    expect(screen.getAllByText('Reply to envelope sender')).toHaveLength(1);
  });

  it('shows the Rspamd settings of the spam and ham reporting bots with Robin\'s defaults', () => {
    render(
      <BotsConfigForm
        config={{
          bots: [
            { botName: 'learnspam', addressPattern: '^spam@', allowedIps: [], allowedTokens: [], endpoint: 'http://rspamd:11334' },
            { botName: 'dmarc', addressPattern: '^dmarc@', allowedIps: [], allowedTokens: [], endpoint: 'https://r.example.net' },
          ],
        }}
        onChange={() => undefined}
      />,
    );

    expect(screen.getAllByText('Learn endpoint URL')).toHaveLength(1);
    expect(screen.getByDisplayValue('http://rspamd:11334')).toBeInTheDocument();
    const isOn = (label: string) => screen.getByText(label).closest('div')!.parentElement!
      .querySelector('button')!.className.includes('bg-robin-orange');
    expect(isOn('Authenticated senders only')).toBe(true);
    expect(isOn('Learn the report itself when nothing is attached')).toBe(false);
    expect(screen.getByDisplayValue('20')).toBeInTheDocument();
    // Rspamd takes its password in a header of its own, which is the choice until another is made.
    expect(screen.getByText('Controller password')).toBeInTheDocument();
    expect(screen.getAllByText('Authentication')).toHaveLength(1);
  });
});
