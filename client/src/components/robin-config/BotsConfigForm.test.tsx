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
});
