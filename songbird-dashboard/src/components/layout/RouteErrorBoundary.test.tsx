import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { Layout } from './Layout';
import { RouteErrorBoundary } from './RouteErrorBoundary';

vi.mock('posthog-js', () => ({
  default: { captureException: vi.fn() },
}));

vi.mock('./Header', () => ({
  Header: () => <header>Songbird header</header>,
}));

vi.mock('./Sidebar', () => ({
  Sidebar: () => <nav>Songbird sidebar</nav>,
}));

import posthog from 'posthog-js';

function BrokenPage(): never {
  throw new Error('commands blew up');
}

describe('RouteErrorBoundary', () => {
  let consoleError: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(posthog.captureException).mockClear();
  });

  afterEach(() => {
    consoleError.mockRestore();
  });

  it('renders the fallback when a child throws and keeps the layout mounted', () => {
    render(
      <MemoryRouter initialEntries={['/commands']}>
        <Routes>
          <Route element={<Layout />}>
            <Route path="/commands" element={<BrokenPage />} />
          </Route>
        </Routes>
      </MemoryRouter>
    );

    expect(screen.getByRole('alert')).toHaveTextContent('Something went wrong');
    expect(screen.getByRole('button', { name: 'Reload' })).toBeInTheDocument();
    expect(screen.getByText('Songbird header')).toBeInTheDocument();
    expect(screen.getByText('Songbird sidebar')).toBeInTheDocument();
    expect(consoleError).toHaveBeenCalled();
    expect(posthog.captureException).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'commands blew up' }),
      expect.objectContaining({ componentStack: expect.any(String) })
    );
  });

  it('calls the reload action from the fallback', () => {
    const onReload = vi.fn();
    render(
      <MemoryRouter>
        <RouteErrorBoundary onReload={onReload}>
          <BrokenPage />
        </RouteErrorBoundary>
      </MemoryRouter>
    );

    fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
    expect(onReload).toHaveBeenCalledOnce();
  });
});
