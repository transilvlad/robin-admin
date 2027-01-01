import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BotsConfigForm } from './BotsConfigForm';
import type { BotDefinition } from '../../types/robin-config';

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

  /** Renders one bot and returns what the form hands on when a select showing `shown` is set to `value`. */
  function choose(bot: BotDefinition, shown: string, value: string): BotDefinition {
    const onChange = vi.fn();
    render(<BotsConfigForm config={{ bots: [bot], retry: { enabled: false } }} onChange={onChange} />);
    fireEvent.change(screen.getByDisplayValue(shown), { target: { value } });
    expect(onChange).toHaveBeenCalledTimes(1);
    // The rest of the file is handed on as it was.
    expect(onChange.mock.calls[0][0].retry).toEqual({ enabled: false });
    cleanup();
    return onChange.mock.calls[0][0].bots[0];
  }
  const base = { addressPattern: '^bot@', allowedIps: ['192.0.2.1'], allowedTokens: ['t'] };
  const endpoint = { endpoint: 'https://r.example.net', authType: 'bearer' as const, authValue: 'secret', insecure: true, headers: { 'X-Key': 'k' } };
  const DMARC = 'DMARC - Extract and POST DMARC reports';
  const SESSION = 'Session - SMTP session diagnostic info';
  const EMAIL = 'Email - Comprehensive email security analysis';
  const LEARN_SPAM = 'Learn spam - Train Rspamd with mail users report as spam';

  it('drops the sign-in value when a report bot signs in another way', () => {
    const bot = { ...base, botName: 'dmarc', ...endpoint };
    const none = choose(bot, 'Bearer token', 'none');
    expect(none).toEqual({ ...base, botName: 'dmarc', endpoint: endpoint.endpoint, authType: 'none', insecure: true, headers: endpoint.headers });
    expect(none).not.toHaveProperty('authValue');
    // A token is not a username and password either.
    expect(choose(bot, 'Bearer token', 'basic')).not.toHaveProperty('authValue');
    expect(choose({ ...bot, authType: 'basic', authValue: 'u:p' }, 'Basic', 'bearer')).not.toHaveProperty('authValue');
  });

  it('does not keep an API key as the Rspamd controller password of a learning bot', () => {
    const bot = { ...base, botName: 'learnham', ...endpoint, requireAuth: false };
    const password = choose(bot, 'Bearer token (Robin Admin API key)', 'none');
    expect(password).not.toHaveProperty('authValue');
    expect(password).toMatchObject({ authType: 'none', endpoint: endpoint.endpoint, requireAuth: false });
    // Nor a controller password, entered with no sign-in chosen yet, as a key.
    const { authType: _unset, ...unset } = bot;
    expect(choose(unset, 'Rspamd controller password', 'bearer')).not.toHaveProperty('authValue');
  });

  it('keeps the value while it is typed, and hands it on with the way to sign in', () => {
    const onChange = vi.fn();
    render(<BotsConfigForm config={{ bots: [{ ...base, botName: 'dmarc', ...endpoint }] }} onChange={onChange} />);
    fireEvent.change(screen.getByDisplayValue('secret'), { target: { value: 'newer' } });
    expect(onChange.mock.calls[0][0].bots[0]).toEqual({ ...base, botName: 'dmarc', ...endpoint, authValue: 'newer' });
  });

  it('keeps the endpoint and its sign-in between bots of the same kind', () => {
    expect(choose({ ...base, botName: 'dmarc', ...endpoint }, DMARC, 'tlsrpt')).toEqual({ ...base, botName: 'tlsrpt', ...endpoint });
    const learn = { ...base, botName: 'learnspam', ...endpoint, requireAuth: false, wholeMessage: true, maxMessages: 5 };
    expect(choose(learn, LEARN_SPAM, 'learnham')).toEqual({ ...learn, botName: 'learnham' });
  });

  it('drops the endpoint and its sign-in when a report bot becomes one that has none', () => {
    const next = choose({ ...base, botName: 'dmarc', ...endpoint }, DMARC, 'session');
    expect(next).toEqual({ ...base, botName: 'session' });
    expect(Object.keys(next).sort()).toEqual(['addressPattern', 'allowedIps', 'allowedTokens', 'botName']);
  });

  it('does not take a report endpoint and its token over to a learning bot, or back', () => {
    const toLearn = choose({ ...base, botName: 'forensic', ...endpoint }, 'Forensic - Extract and POST failure reports', 'learnspam');
    expect(Object.keys(toLearn).sort()).toEqual(['addressPattern', 'allowedIps', 'allowedTokens', 'botName']);
    // With no sign-in chosen the value is the controller password, which a report bot would hide.
    const learn = { ...base, botName: 'learnspam', endpoint: 'http://rspamd:11334', authValue: 'controller', requireAuth: false, wholeMessage: true, maxMessages: 5 };
    const toReport = choose(learn, LEARN_SPAM, 'dmarc');
    expect(toReport).toEqual({ ...base, botName: 'dmarc' });
    expect(Object.keys(toReport).sort()).toEqual(['addressPattern', 'allowedIps', 'allowedTokens', 'botName']);
  });

  it('keeps only the reply address choice between the session and email bots', () => {
    const email = { ...base, botName: 'email', replyToEnvelope: true, spfCheckEnabled: false, rblProviders: ['bl.example.net'], portCheckPorts: [25, 587] };
    const session = choose(email, EMAIL, 'session');
    expect(session).toEqual({ ...base, botName: 'session', replyToEnvelope: true });
    expect(Object.keys(session).sort()).toEqual(['addressPattern', 'allowedIps', 'allowedTokens', 'botName', 'replyToEnvelope']);
    expect(choose({ ...base, botName: 'session', replyToEnvelope: false }, SESSION, 'email')).toEqual({ ...base, botName: 'email', replyToEnvelope: false });
    // Neither goes to a bot that sends no reply.
    expect(choose(email, EMAIL, 'tlsrpt')).toEqual({ ...base, botName: 'tlsrpt' });
    expect(choose({ ...base, botName: 'session' }, SESSION, 'email')).not.toHaveProperty('replyToEnvelope');
  });

  it('changes only the bot whose type was chosen', () => {
    const onChange = vi.fn();
    const other = { ...base, botName: 'tlsrpt', ...endpoint };
    render(<BotsConfigForm config={{ bots: [other, { ...base, botName: 'dmarc', ...endpoint }] }} onChange={onChange} />);
    fireEvent.change(screen.getByDisplayValue(DMARC), { target: { value: 'session' } });
    expect(onChange.mock.calls[0][0].bots).toEqual([other, { ...base, botName: 'session' }]);
    expect(onChange.mock.calls[0][0].bots[0]).toBe(other);
  });
});
