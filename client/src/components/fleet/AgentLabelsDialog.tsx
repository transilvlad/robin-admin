import { useState, type FormEvent } from 'react';
import { agentsApi, ApiError } from '../../api/client';
import type { FleetAgent } from '../../types';
import { labelsToText, textToLabels } from '../../utils/labels';
import { Button } from '../ui/Button';
import { Modal } from '../ui/Modal';

export function AgentLabelsDialog({ agent, onClose, onSaved }: {
  agent: FleetAgent;
  onClose: () => void;
  onSaved: (agent: FleetAgent) => void;
}) {
  const [text, setText] = useState(() => labelsToText(agent.labels));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const parsed = textToLabels(text);
    if (parsed.error) {
      setError(parsed.error);
      return;
    }
    setSaving(true);
    setError('');
    try {
      const { data } = await agentsApi.updateLabels(agent.agentId, parsed.labels);
      if (data) onSaved(data);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to save labels');
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal isOpen title={`Labels for ${agent.name}`} onClose={() => { if (!saving) onClose(); }}>
      <form className="space-y-4" onSubmit={submit}>
        <label className="block space-y-1 text-sm font-medium">
          <span>One <code>key=value</code> per line</span>
          <textarea className="input min-h-28 font-mono text-sm" value={text} disabled={saving}
            placeholder={'env=staging\nrole=mail'} onChange={event => setText(event.target.value)} />
        </label>
        <p className="text-sm text-gray-500 dark:text-gray-400">
          SSH access grants can match these labels.
        </p>
        {error && <p role="alert" className="text-sm text-red-600 dark:text-red-400">{error}</p>}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="secondary" onClick={onClose} disabled={saving}>Cancel</Button>
          <Button type="submit" isLoading={saving}>Save labels</Button>
        </div>
      </form>
    </Modal>
  );
}
