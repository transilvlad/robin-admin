import { beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import SourcesPage from './Sources';

const { auth, getSources } = vi.hoisted(() => ({ auth: { canEdit: true }, getSources: vi.fn() }));
vi.mock('../hooks/useAuth', () => ({ useCanEdit: () => auth.canEdit }));
vi.mock('../api/client', async importOriginal => ({
  ...await importOriginal<typeof import('../api/client')>(),
  reportingApi: { getSources },
}));

const source = {
  key: 'mailer', displayName: 'Mailer', domain: null, ips: ['192.0.2.1'], ipCount: 1, countries: [], domains: [],
  volume: 5, compliant: 0, nonCompliant: 5, reviewState: 'pending', bucket: 'non_compliant',
  breakdown: { byReason: {}, dkimPass: 0, spfPass: 0 }, hostnames: [],
};

beforeEach(() => {
  cleanup();
  vi.clearAllMocks();
  getSources.mockResolvedValue({ data: [source], meta: {}, pagination: { total: 1 } });
});

it.each([[true, 1], [false, 0]])('offers identifying and reviewing sources only to editors (editor: %s)', async (canEdit, offered) => {
  auth.canEdit = canEdit;
  render(<MemoryRouter><SourcesPage /></MemoryRouter>);
  fireEvent.click(await screen.findByText('Mailer'));
  await screen.findByText('Your decision');
  expect(screen.queryAllByRole('button', { name: 'Identify sources' })).toHaveLength(offered);
  expect(screen.queryAllByRole('button', { name: 'Mark authorised' })).toHaveLength(offered);
});
