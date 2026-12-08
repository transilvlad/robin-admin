import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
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
