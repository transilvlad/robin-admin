import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PortConfig } from '../../types/robin-config';
import { ServerConfigForm } from './ServerConfigForm';

describe('ServerConfigForm security records', () => {
  beforeEach(() => {
    cleanup();
  });

  it('keeps connection settings hidden while recording is disabled', () => {
    render(<ServerConfigForm config={{}} onChange={() => undefined} />);

    expect(screen.getByRole('button', { name: /Security records/i })).toBeInTheDocument();
    expect(screen.queryByText('JDBC URL')).not.toBeInTheDocument();
  });

  it('updates nested settings without dropping existing values', () => {
    const onChange = vi.fn();
    render(
      <ServerConfigForm
        config={{ securityRecord: { onFailure: 'continue', pgsql: { enabled: true, tableName: 'audit' } } }}
        onChange={onChange}
      />,
    );

    fireEvent.change(screen.getByDisplayValue('Continue - Keep mail flowing'), { target: { value: 'reject' } });
    expect(onChange).toHaveBeenLastCalledWith({
      securityRecord: { onFailure: 'reject', pgsql: { enabled: true, tableName: 'audit' } },
    });

    fireEvent.change(screen.getByDisplayValue('12'), { target: { value: '6' } });
    expect(onChange).toHaveBeenLastCalledWith({
      securityRecord: { onFailure: 'continue', pgsql: { enabled: true, tableName: 'audit', retentionMonths: 6 } },
    });
  });
});

describe('ServerConfigForm port settings', () => {
  beforeEach(() => {
    cleanup();
  });

  const input = (label: string) => screen.getByText(label).closest('.space-y-1')!.querySelector('input')!;

  it('shows Robin\'s defaults for unset pool and stress settings', () => {
    render(<ServerConfigForm config={{}} onChange={() => undefined} />);
    fireEvent.click(screen.getByRole('button', { name: /^SMTP Port Configuration/ }));

    expect(input('Max pool size')).toHaveValue(100);
    expect(input('Max total connections')).toHaveValue(100);
    expect(input('Stress command timeout')).toHaveValue(10);
    expect(input('Stress threshold')).toHaveValue(80);
  });

  it('keeps the other port settings when a stress setting changes', () => {
    const onChange = vi.fn();
    render(<ServerConfigForm config={{ smtpConfig: { maxTotalConnections: 500 } as PortConfig }} onChange={onChange} />);
    fireEvent.click(screen.getByRole('button', { name: /^SMTP Port Configuration/ }));

    fireEvent.change(input('Stress threshold'), { target: { value: '90' } });
    expect(onChange).toHaveBeenLastCalledWith({ smtpConfig: { maxTotalConnections: 500, stressThresholdPercent: 90 } });
  });
});
