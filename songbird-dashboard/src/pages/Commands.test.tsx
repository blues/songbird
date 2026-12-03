import { describe, it, expect, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { Command, Device } from '@/types';
import { Commands } from './Commands';

// Radix Select touches these browser APIs, which jsdom does not implement.
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};
HTMLElement.prototype.hasPointerCapture ??= () => false;
HTMLElement.prototype.setPointerCapture ??= () => {};
HTMLElement.prototype.releasePointerCapture ??= () => {};
Element.prototype.scrollIntoView ??= () => {};

const { mockUseAllCommands, mockUseDevices, mockCanSend } = vi.hoisted(() => ({
  mockUseAllCommands: vi.fn(),
  mockUseDevices: vi.fn(),
  mockCanSend: vi.fn(),
}));

vi.mock('@/hooks/useCommands', () => ({
  useAllCommands: (...args: unknown[]) => mockUseAllCommands(...args),
  useSendPing: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useSendLocate: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useSendPlayMelody: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useDeleteCommand: () => ({ mutate: vi.fn(), isPending: false }),
}));

vi.mock('@/hooks/useDevices', () => ({
  useDevices: () => mockUseDevices(),
}));

vi.mock('@/hooks/useAuth', () => ({
  useCanSendCommands: () => mockCanSend(),
}));

const device: Device = {
  serial_number: 'songbird01-bds',
  device_uid: 'dev:864475040000001',
  name: 'Field Kit Alpha',
  status: 'online',
  mode: 'demo',
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
};

/**
 * Shape produced when a command ack is stored with UpdateItem before the
 * command row exists. DynamoDB creates the item with only the key and the
 * SET attributes, so `created_at` is absent. Passing that through
 * date-fns threw RangeError and unmounted the app.
 */
const ackWithoutCreatedAt = {
  command_id: 'cmd_ack_only',
  device_uid: device.device_uid,
  serial_number: device.serial_number,
  cmd: 'ping',
  status: 'ok',
  ack_message: 'pong',
} as Command;

describe('Commands', () => {
  it('renders history when a command is missing created_at', () => {
    mockCanSend.mockReturnValue({ canSend: true, isLoading: false });
    mockUseDevices.mockReturnValue({ data: { devices: [device] } });
    mockUseAllCommands.mockReturnValue({
      data: { commands: [ackWithoutCreatedAt], total: 1 },
      isLoading: false,
      error: null,
    });

    render(
      <MemoryRouter>
        <Commands />
      </MemoryRouter>
    );

    expect(screen.getByRole('heading', { name: 'Commands' })).toBeInTheDocument();
    expect(screen.getByText('Field Kit Alpha')).toBeInTheDocument();
    expect(screen.getByText('OK')).toBeInTheDocument();
    expect(screen.getByText('pong')).toBeInTheDocument();
    // Missing timestamp is rendered, not thrown.
    expect(screen.getByText('--')).toBeInTheDocument();
  });
});

function renderHistory(command: Command) {
  mockCanSend.mockReturnValue({ canSend: false, isLoading: false });
  mockUseDevices.mockReturnValue({ data: { devices: [device] } });
  mockUseAllCommands.mockReturnValue({
    data: { commands: [command], total: 1 },
    isLoading: false,
    error: null,
  });

  render(
    <MemoryRouter>
      <Commands />
    </MemoryRouter>
  );
}

function historyRow(overrides: Partial<Command> = {}): Command {
  return {
    command_id: 'cmd-ack',
    device_uid: device.device_uid,
    serial_number: device.serial_number,
    cmd: 'ping',
    status: 'ok',
    created_at: '2026-12-03T12:00:00Z',
    ...overrides,
  };
}

function messageCell(): HTMLElement {
  const row = screen.getAllByRole('row').find((candidate) => within(candidate).queryByText('Ping'));
  if (!row) throw new Error('command row not found');
  return within(row).getAllByRole('cell')[3];
}

describe('command ack text', () => {
  it('shows message from a command row', () => {
    renderHistory(historyRow({ message: 'located', ack_message: 'stale ack' }));

    expect(messageCell()).toHaveTextContent('located');
    expect(screen.queryByText('stale ack')).not.toBeInTheDocument();
  });

  it('shows ack_message from a legacy command row', () => {
    renderHistory(historyRow({ ack_message: 'pong' }));

    expect(messageCell()).toHaveTextContent('pong');
  });

  it("shows '-' when a command row has neither message nor ack_message", () => {
    renderHistory(historyRow());

    expect(messageCell()).toHaveTextContent('-');
  });

  it('falls through an empty message to ack_message', () => {
    renderHistory(historyRow({ message: '  ', ack_message: 'pong' }));

    expect(messageCell()).toHaveTextContent('pong');
  });

  it('renders a long or multiline ack as plain text on one line', () => {
    const text = `line one\nline two <img src=x onerror=alert(1)> ${'M'.repeat(80)}`;
    renderHistory(historyRow({ message: text }));

    const cell = messageCell();
    expect(cell.querySelector('img, script')).toBeNull();
    expect(cell).toHaveTextContent('line one line two <img src=x onerror=alert(1)>');
    const clipped = cell.querySelector('span');
    expect(clipped).toHaveClass('truncate', 'max-w-xs');
    expect(clipped).toHaveAttribute('title', text.trim());
  });

  it('shows a dash when message is not text', () => {
    renderHistory(historyRow({ message: { evil: '<img src=x>' } as unknown as string }));

    const cell = messageCell();
    expect(cell.querySelector('img')).toBeNull();
    expect(cell).toHaveTextContent('-');
    expect(cell.querySelector('span')).not.toHaveAttribute('title');
  });
});
