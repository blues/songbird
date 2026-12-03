import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { CommandPanel } from './CommandPanel';
import { useCanUnlockDevice } from '@/hooks/useAuth';
import type { Command } from '@/types';

const mockPingMutate = vi.fn();
const mockLocateMutate = vi.fn();
const mockMelodyMutate = vi.fn();
const mockUnlockMutate = vi.fn();

vi.mock('@/hooks/useCommands', () => ({
  useSendPing: vi.fn(() => ({ mutate: mockPingMutate, isPending: false })),
  useSendLocate: vi.fn(() => ({ mutate: mockLocateMutate, isPending: false })),
  useSendPlayMelody: vi.fn(() => ({ mutate: mockMelodyMutate, isPending: false })),
  useSendUnlock: vi.fn(() => ({ mutate: mockUnlockMutate, isPending: false })),
}));

vi.mock('@/hooks/useAuth', () => ({
  useCanUnlockDevice: vi.fn(() => ({ canUnlock: false })),
}));

vi.mock('@/utils/formatters', () => ({
  formatRelativeTime: vi.fn(() => '2 minutes ago'),
}));

const mockToast = vi.fn();
vi.mock('@/components/ui/use-toast', () => ({
  useToast: () => ({ toast: mockToast }),
}));

// Radix UI Slider uses ResizeObserver which is not available in jsdom
globalThis.ResizeObserver = class ResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
};

beforeEach(() => {
  // mockReset drops a previous mockImplementation. mockClear would leave the
  // failure handler from the error-toast cases attached to later tests.
  mockPingMutate.mockReset();
  mockLocateMutate.mockReset();
  mockMelodyMutate.mockReset();
  mockUnlockMutate.mockReset();
  mockToast.mockReset();
  vi.mocked(useCanUnlockDevice).mockReturnValue({ canUnlock: false });
});

describe('CommandPanel', () => {
  const defaultProps = {
    serialNumber: 'songbird01-bds',
    audioEnabled: true,
  };

  it('renders "Command & Control" title', () => {
    render(<CommandPanel {...defaultProps} />);
    expect(screen.getByText('Command & Control')).toBeInTheDocument();
  });

  it('ping button calls mutate with serialNumber on click', () => {
    render(<CommandPanel {...defaultProps} />);

    const pingButton = screen.getByRole('button', { name: /ping/i });
    fireEvent.click(pingButton);
    expect(mockPingMutate).toHaveBeenCalledWith(
      'songbird01-bds',
      expect.objectContaining({ onError: expect.any(Function) })
    );
  });

  it.each([
    {
      command: 'ping',
      mutate: mockPingMutate,
      trigger: () => {
        fireEvent.click(screen.getByRole('button', { name: /ping/i }));
      },
    },
    {
      command: 'locate',
      mutate: mockLocateMutate,
      trigger: () => {
        fireEvent.click(screen.getByRole('button', { name: /locate/i }));
      },
    },
    {
      command: 'melody',
      mutate: mockMelodyMutate,
      trigger: () => {
        const row = screen.getByText('Play Melody').nextElementSibling;
        if (!row) throw new Error('melody controls missing');
        const buttons = within(row as HTMLElement).getAllByRole('button');
        fireEvent.click(buttons[buttons.length - 1]);
      },
    },
    {
      command: 'unlock',
      mutate: mockUnlockMutate,
      props: { transitLocked: true, assignedTo: 'user@test.com' },
      prepare: () => {
        vi.mocked(useCanUnlockDevice).mockReturnValue({ canUnlock: true });
      },
      trigger: () => {
        fireEvent.click(screen.getByRole('button', { name: /override lock/i }));
        fireEvent.click(screen.getByRole('button', { name: /confirm unlock/i }));
      },
    },
  ])(
    'shows a destructive toast when the $command command fails',
    ({ command, mutate, trigger, props, prepare }) => {
      prepare?.();
      mutate.mockImplementation((_vars: unknown, opts?: { onError?: (error: unknown) => void }) => {
        opts?.onError?.(new Error('network down'));
      });

      render(<CommandPanel {...defaultProps} {...props} />);
      trigger();

      expect(mockToast).toHaveBeenCalledWith(
        expect.objectContaining({
          variant: 'destructive',
          title: `Failed to send ${command} command`,
          description: 'network down',
        })
      );
    }
  );

  it('does not toast when a later command click has no failure handler', () => {
    render(<CommandPanel {...defaultProps} />);
    fireEvent.click(screen.getByRole('button', { name: /ping/i }));
    fireEvent.click(screen.getByRole('button', { name: /locate/i }));
    expect(mockToast).not.toHaveBeenCalled();
  });

  it('ping button is disabled when audioEnabled is false', () => {
    render(<CommandPanel {...defaultProps} audioEnabled={false} />);
    const pingButton = screen.getByRole('button', { name: /ping/i });
    expect(pingButton).toBeDisabled();
  });

  it('shows audio disabled notice when audioEnabled is false', () => {
    render(<CommandPanel {...defaultProps} audioEnabled={false} />);
    expect(screen.getByText('Audio is disabled on this device')).toBeInTheDocument();
  });

  it('does not show lock override section when device is not locked', () => {
    render(<CommandPanel {...defaultProps} />);
    expect(screen.queryByText('Device Lock Override')).not.toBeInTheDocument();
  });

  it('shows lock override when device is locked and canUnlock is true', () => {
    vi.mocked(useCanUnlockDevice).mockReturnValue({ canUnlock: true });

    render(
      <CommandPanel
        {...defaultProps}
        transitLocked={true}
        assignedTo="user@test.com"
      />
    );
    expect(screen.getByText('Device Lock Override')).toBeInTheDocument();
  });

  it('displays last command with status "ok"', () => {
    const lastCommand: Command = {
      command_id: 'cmd-1',
      device_uid: 'dev:123',
      cmd: 'ping',
      status: 'ok',
      created_at: Date.now(),
    };
    render(<CommandPanel {...defaultProps} lastCommand={lastCommand} />);
    expect(screen.getByText('✓ OK')).toBeInTheDocument();
  });

  it('displays last command with status "queued"', () => {
    const lastCommand: Command = {
      command_id: 'cmd-2',
      device_uid: 'dev:123',
      cmd: 'ping',
      status: 'queued',
      created_at: Date.now(),
    };
    render(<CommandPanel {...defaultProps} lastCommand={lastCommand} />);
    expect(screen.getByText('⏳ Queued')).toBeInTheDocument();
  });

  it('shows Offline and a queue warning when the device was last seen months ago', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-03T21:00:00.000Z'));
    try {
      render(
        <CommandPanel
          {...defaultProps}
          connectionStatus="online"
          lastSeen="2026-03-03T21:00:00.000Z"
        />
      );
      const status = screen.getByTestId('device-connection-status');
      expect(status).toHaveTextContent('Offline');
      expect(status).toHaveTextContent(/last seen/i);
      expect(screen.getByText('Commands queue until the device syncs.')).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows Connected when the device was seen within 15 minutes', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-03T21:00:00.000Z'));
    try {
      render(
        <CommandPanel
          {...defaultProps}
          connectionStatus="offline"
          lastSeen="2026-12-03T20:50:00.000Z"
        />
      );
      const status = screen.getByTestId('device-connection-status');
      expect(status).toHaveTextContent('Connected');
      expect(status).not.toHaveTextContent('Offline');
      expect(screen.queryByText('Commands queue until the device syncs.')).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('displays last command with status "error"', () => {
    const lastCommand: Command = {
      command_id: 'cmd-3',
      device_uid: 'dev:123',
      cmd: 'ping',
      status: 'error',
      created_at: Date.now(),
    };
    render(<CommandPanel {...defaultProps} lastCommand={lastCommand} />);
    expect(screen.getByText('✗ Error')).toBeInTheDocument();
  });
});
