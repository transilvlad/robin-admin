import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { sendSmtpMail } from './smtp-client.js';

type SendSmtpMailInput = Parameters<typeof sendSmtpMail>[0];

let server: net.Server | null = null;
const sockets = new Set<net.Socket>();

afterEach(async () => {
  for (const socket of sockets) socket.destroy();
  sockets.clear();
  await new Promise<void>((resolve) => { if (server) server.close(() => resolve()); else resolve(); });
  server = null;
});

/** A relay answering each line it is sent as `answer` says; null hangs up. */
async function relay(greeting: string | null, answer: (line: string) => string | null | undefined): Promise<SendSmtpMailInput> {
  server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => undefined);
    if (greeting === null) { socket.end(); return; }
    if (greeting) socket.write(greeting);
    let inData = false;
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk.toString();
      let end: number;
      while ((end = buffer.indexOf('\r\n')) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (inData && line !== '.') continue;
        inData = line === 'DATA';
        const reply = answer(line);
        if (reply === null) { socket.end(); return; }
        if (reply) socket.write(reply);
      }
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()));
  return {
    relay: {
      id: 1, name: 'Test', smtpHost: '127.0.0.1', smtpPort: (server.address() as net.AddressInfo).port,
      smtpSecurity: 'none', tlsMode: 'strict', username: null, password: null,
    },
    sender: { fromName: 'Robin', fromEmail: 'robin@example.test', replyTo: null, envelopeFrom: null },
    to: 'user@example.test', subject: 'Test', text: 'Hello', html: null,
  } as unknown as SendSmtpMailInput;
}

const accept = (line: string) => {
  if (line === 'DATA') return '354 go\r\n';
  if (line === 'QUIT') return '221 bye\r\n';
  return '250 ok\r\n';
};

describe('SMTP delivery', () => {
  it('delivers a message', async () => {
    await expect(sendSmtpMail(await relay('220 hi\r\n', accept))).resolves.toMatchObject({ accepted: true });
  });

  it('fails, to be tried again, when the relay hangs up', async () => {
    await expect(sendSmtpMail(await relay(null, accept), 5_000)).resolves.toMatchObject({
      accepted: false, retryable: true, error: expect.stringContaining('connection closed') as string,
    });
  });

  it('fails when the relay hangs up in the middle of a delivery', async () => {
    const input = await relay('220 hi\r\n', (line) => line.startsWith('RCPT') ? null : accept(line));
    await expect(sendSmtpMail(input, 5_000)).resolves.toMatchObject({ accepted: false, retryable: true });
  });

  it('gives up on a relay that keeps talking without ever finishing', async () => {
    const input = await relay('', accept);
    const timer = setInterval(() => { for (const socket of sockets) socket.write('220-wait\r\n'); }, 20);
    try {
      await expect(sendSmtpMail(input, 300)).resolves.toMatchObject({ accepted: false, retryable: true, error: 'SMTP delivery timed out' });
    } finally {
      clearInterval(timer);
    }
  });

  it('counts an accepted message as sent when the goodbye is lost', async () => {
    const input = await relay('220 hi\r\n', (line) => line === 'QUIT' ? null : accept(line));
    await expect(sendSmtpMail(input, 5_000)).resolves.toMatchObject({ accepted: true });
  });
});
