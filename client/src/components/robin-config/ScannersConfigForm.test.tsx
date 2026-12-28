import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ScannersConfigForm } from './ScannersConfigForm';
import { scannerConfigErrors } from './scannerValidation';
import type { ScannersConfig } from '../../types/robin-config';

const valid: ScannersConfig = {
  enabled: true,
  stages: [{ id: 'primary', url: 'https://scanner.example.net', token: '{$secret:SCANNER_TOKEN}' }],
  policies: [{ id: 'all', recipientDomains: ['*'], stages: [{ stage: 'primary', onFailure: 'reject' }] }],
};

describe('scannerConfigErrors', () => {
  it('accepts a valid configuration', () => {
    expect(scannerConfigErrors(valid)).toEqual([]);
  });

  it('reports settings Robin would refuse', () => {
    const errors = scannerConfigErrors({
      enabled: true,
      stages: [{ id: 'primary', url: 'http://scanner.example.net?x=1', token: 'bad token', timeoutSeconds: 200 }],
      policies: [{
        id: 'all',
        recipientDomains: ['Example.org'],
        allowedHeaders: ['X-Other'],
        stages: [{ stage: 'primary' }, { stage: 'missing' }],
      }],
    });
    expect(errors).toEqual(expect.arrayContaining([
      expect.stringContaining('URL'),
      expect.stringContaining('token'),
      expect.stringContaining('recipient domains'),
      expect.stringContaining('allowed headers'),
      expect.stringContaining('"missing"'),
    ]));
  });

  it('requires stages and policies when enabled', () => {
    expect(scannerConfigErrors({ enabled: true })).toHaveLength(1);
    expect(scannerConfigErrors({ enabled: false })).toEqual([]);
  });

  it('limits the total timeout of a policy chain', () => {
    const stages = ['a', 'b'].map((id) => ({ id, url: 'https://s.example.net', token: 't', timeoutSeconds: 200 }));
    const errors = scannerConfigErrors({
      stages,
      policies: [{ id: 'p', recipientDomains: ['*'], stages: [{ stage: 'a' }, { stage: 'b' }] }],
    });
    expect(errors).toEqual([expect.stringContaining('400s')]);
  });
});

describe('ScannersConfigForm', () => {
  beforeEach(() => {
    cleanup();
  });

  it('removes a step override when set back to the policy default', () => {
    const onChange = vi.fn();
    render(<ScannersConfigForm config={valid} onChange={onChange} />);

    const select = screen.getAllByDisplayValue('Reject - Return 5xx error to sender')[0];
    fireEvent.change(select, { target: { value: 'inherit' } });

    const step = onChange.mock.calls[0][0].policies[0].stages[0];
    expect(step).toEqual({ stage: 'primary' });
  });

  it('sets a stage CA file and removes it when cleared', () => {
    const onChange = vi.fn();
    render(<ScannersConfigForm config={valid} onChange={onChange} />);

    const input = screen.getByPlaceholderText('/run/secrets/module_tls_ca');
    fireEvent.change(input, { target: { value: '/run/secrets/module_tls_ca' } });
    expect(onChange.mock.calls[0][0].stages[0].caFile).toBe('/run/secrets/module_tls_ca');

    cleanup();
    const stages = [{ ...valid.stages![0], caFile: '/run/secrets/module_tls_ca' }];
    render(<ScannersConfigForm config={{ ...valid, stages }} onChange={onChange} />);
    fireEvent.change(screen.getByPlaceholderText('/run/secrets/module_tls_ca'), { target: { value: '' } });
    expect(onChange.mock.calls[1][0].stages[0]).toEqual(valid.stages![0]);
  });

  it('shows the stage retry default and sets it, also to zero', () => {
    const onChange = vi.fn();
    render(<ScannersConfigForm config={valid} onChange={onChange} />);

    const input = screen.getByText('Retry after').closest('.space-y-1')!.querySelector('input')!;
    expect(input).toHaveValue(30);
    fireEvent.change(input, { target: { value: '0' } });
    expect(onChange.mock.calls[0][0].stages[0].retrySeconds).toBe(0);
  });

  it('shows Robin validation errors', () => {
    render(<ScannersConfigForm config={{ enabled: true }} onChange={() => undefined} />);
    expect(screen.getByRole('alert')).toHaveTextContent('at least one stage and one policy');
  });
});
