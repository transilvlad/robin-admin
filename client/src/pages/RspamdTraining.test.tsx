import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { RspamdTrainingPage } from './RspamdTraining';

const { listSamples, getClassifiers, deleteSample } = vi.hoisted(() => ({
  listSamples: vi.fn(),
  getClassifiers: vi.fn(),
  deleteSample: vi.fn(),
}));

vi.mock('../api/client', () => ({
  ApiError: class ApiError extends Error {},
  rspamdApi: { listSamples, getClassifiers, deleteSample },
}));

// One object for every render, as the real context gives: a new one would
// load the list again each time.
const { services } = vi.hoisted(() => ({
  services: { selectedRspamdService: { serviceId: 'rspamd-1', name: 'Rspamd', serviceType: 'rspamd' } },
}));

vi.mock('../context/ServiceContext', () => ({
  useServices: () => services,
}));

vi.mock('../components/fleet/PageServiceSelector', () => ({
  PageServiceSelector: () => <div data-testid="selector" />,
}));

const sample = {
  id: 7,
  filename: 'offer.eml',
  label: 'spam',
  sourceType: 'import',
  learnStatus: 'learned',
  storedRelpath: 'spam/offer.eml',
  createdAt: '2026-01-01T00:00:00.000Z',
};

// The filters of each request for the list, in the order they were made.
const asked = () => listSamples.mock.calls.map(([options]) => options);

async function shown() {
  expect(await screen.findByText('offer.eml')).toBeInTheDocument();
}

describe('RspamdTrainingPage', () => {
  beforeEach(() => {
    cleanup();
    vi.clearAllMocks();
    listSamples.mockResolvedValue({ data: [sample], pagination: { page: 1, limit: 25, totalPages: 3, total: 60 } });
    getClassifiers.mockResolvedValue({ data: null });
    deleteSample.mockResolvedValue({});
  });

  it('loads the first page without filters for the selected service', async () => {
    render(<RspamdTrainingPage />);
    await shown();

    expect(asked()).toEqual([{ page: 1, limit: 25, search: undefined, label: '', status: '', source: '' }]);
    expect(getClassifiers).toHaveBeenCalledWith('rspamd-1');
    expect(screen.getByText('60 sample(s) total')).toBeInTheDocument();
    expect(screen.getByText('Page 1 of 3')).toBeInTheDocument();
  });

  it('searches from the first page on Enter and on Apply filters', async () => {
    render(<RspamdTrainingPage />);
    await shown();

    fireEvent.change(screen.getByLabelText('Search'), { target: { value: ' offer ' } });
    expect(listSamples).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(screen.getByLabelText('Search'), { key: 'Enter' });
    await shown();
    expect(asked()[1]).toMatchObject({ page: 1, search: 'offer' });

    fireEvent.click(screen.getByRole('button', { name: 'Apply filters' }));
    await shown();
    expect(asked()[2]).toMatchObject({ page: 1, search: 'offer' });
    expect(listSamples).toHaveBeenCalledTimes(3);
  });

  it('reloads once with the search cleared when Reset follows a search', async () => {
    render(<RspamdTrainingPage />);
    await shown();
    fireEvent.change(screen.getByLabelText('Search'), { target: { value: 'offer' } });
    fireEvent.keyDown(screen.getByLabelText('Search'), { key: 'Enter' });
    await shown();

    fireEvent.click(screen.getByRole('button', { name: 'Reset' }));
    await shown();

    expect(listSamples).toHaveBeenCalledTimes(3);
    expect(asked()[2]).toEqual({ page: 1, limit: 25, search: undefined, label: '', status: '', source: '' });
    expect(screen.getByLabelText('Search')).toHaveValue('');
  });

  it('reloads once with every filter cleared when Reset follows a selected filter', async () => {
    render(<RspamdTrainingPage />);
    await shown();
    fireEvent.change(screen.getByLabelText('Search'), { target: { value: 'offer' } });
    fireEvent.change(screen.getByLabelText('Label'), { target: { value: 'ham' } });
    await waitFor(() => expect(listSamples).toHaveBeenCalledTimes(2));
    await shown();
    fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'failed' } });
    await waitFor(() => expect(listSamples).toHaveBeenCalledTimes(3));
    await shown();
    fireEvent.change(screen.getByLabelText('Source'), { target: { value: 'report' } });
    await waitFor(() => expect(listSamples).toHaveBeenCalledTimes(4));
    await shown();
    expect(asked()[3]).toEqual({ page: 1, limit: 25, search: 'offer', label: 'ham', status: 'failed', source: 'report' });

    fireEvent.click(screen.getByRole('button', { name: 'Reset' }));
    await waitFor(() => expect(listSamples).toHaveBeenCalledTimes(5));
    await shown();

    // No request after Reset asks with a filter from before it.
    expect(listSamples).toHaveBeenCalledTimes(5);
    expect(asked()[4]).toEqual({ page: 1, limit: 25, search: undefined, label: '', status: '', source: '' });
    expect(screen.getByLabelText('Label')).toHaveValue('');
    expect(screen.getByLabelText('Status')).toHaveValue('');
    expect(screen.getByLabelText('Source')).toHaveValue('');
  });

  it('goes back to the first page when Reset is used on a later one', async () => {
    render(<RspamdTrainingPage />);
    await shown();
    listSamples.mockResolvedValueOnce({ data: [sample], pagination: { page: 2, limit: 25, totalPages: 3, total: 60 } });
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(await screen.findByText('Page 2 of 3')).toBeInTheDocument();
    expect(asked()[1]).toMatchObject({ page: 2 });

    fireEvent.click(screen.getByRole('button', { name: 'Reset' }));
    expect(await screen.findByText('Page 1 of 3')).toBeInTheDocument();
    expect(listSamples).toHaveBeenCalledTimes(3);
    expect(asked()[2]).toMatchObject({ page: 1, search: undefined });
  });

  it('keeps the page and the search when a sample is deleted', async () => {
    render(<RspamdTrainingPage />);
    await shown();
    fireEvent.change(screen.getByLabelText('Search'), { target: { value: 'offer' } });
    fireEvent.keyDown(screen.getByLabelText('Search'), { key: 'Enter' });
    await shown();

    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(await screen.findByText('Sample deleted')).toBeInTheDocument();
    expect(deleteSample).toHaveBeenCalledWith(7);
    expect(asked()[2]).toMatchObject({ page: 1, search: 'offer' });
  });

  it('says so when the corpus cannot be loaded', async () => {
    listSamples.mockRejectedValue(new Error('offline'));
    render(<RspamdTrainingPage />);

    expect(await screen.findByText('Failed to load training corpus')).toBeInTheDocument();
    expect(screen.getByText('No training samples to show.')).toBeInTheDocument();
  });
});
