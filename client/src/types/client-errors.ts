export interface ClientErrorReport {
  errorName: string;
  message: string;
  route: string;
  buildId: string;
  stack: string;
  componentStack: string;
  source: 'react' | 'window' | 'unhandledrejection';
}
