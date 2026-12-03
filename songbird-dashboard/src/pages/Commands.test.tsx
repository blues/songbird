import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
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
