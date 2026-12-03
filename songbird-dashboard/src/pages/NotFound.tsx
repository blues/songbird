import { Link } from 'react-router-dom';
import { Button } from '@/components/ui/button';

/**
 * Shown for unknown authenticated routes, inside the app layout so navigation
 * stays on screen.
 */
export function NotFoundPage() {
  return (
    <div className="flex items-center justify-center h-96">
      <div className="text-center space-y-3">
        <h1 className="text-2xl font-bold">Page not found</h1>
        <p className="text-muted-foreground">
          The page you're looking for doesn't exist.
        </p>
        <Button asChild>
          <Link to="/">Back to dashboard</Link>
        </Button>
      </div>
    </div>
  );
}

/**
 * Unknown `/public/...` URLs are outside the signed-in shell. Show the same
 * idea full-screen, with a way back to the app, instead of a blank page.
 */
export function PublicNotFoundPage() {
  return (
    <div className="min-h-screen flex items-center justify-center bg-background">
      <div className="text-center space-y-3">
        <h1 className="text-2xl font-bold">Page not found</h1>
        <p className="text-muted-foreground">
          The page you're looking for doesn't exist.
        </p>
        <Button asChild>
          <Link to="/">Go to dashboard</Link>
        </Button>
      </div>
    </div>
  );
}
