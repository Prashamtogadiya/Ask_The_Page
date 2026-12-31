// An answer that failed: what happened, and what you can do now.
import { AlertCircle, Clock, KeyRound, RotateCw, Shuffle } from 'lucide-react';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { PROVIDER_NAMES } from '@/lib/answer-labels';
import type { Msg } from '@/lib/message';
import { clock, useSecondsLeft } from './countdown';

/** Errors as a shadcn Alert. Rate limits say what happened in plain words, count down, and offer a retry. */
const KEY_ERROR_TITLES: Record<string, string> = {
  missing_key: 'A key is needed',
  key_invalid: 'Your key was rejected',
  no_credit: 'No credit left',
  model_not_found: "That model isn't available",
  bad_credentials: 'A saved key looks broken',
  free_limit: 'Free questions used up for today',
};

/** "Answer with …": another model to use now instead of waiting (lib/models.ts alternativeTo). */
export interface SwitchOffer {
  label: string; // the model
  provider: string;
  onClick: () => void;
}

export function SwitchButton({ offer }: { offer?: SwitchOffer }) {
  if (!offer) return null;
  return (
    <Button
      size="sm"
      className="text-primary-foreground"
      onClick={offer.onClick}
      aria-label={`Answer with ${offer.label} (${offer.provider})`}
    >
      <Shuffle />
      Answer with {offer.label}
    </Button>
  );
}

export function ErrorAlert({
  msg,
  onRetry,
  onSettings,
  switchTo,
}: {
  msg: Msg;
  onRetry?: () => void;
  onSettings?: () => void;
  switchTo?: SwitchOffer;
}) {
  const left = useSecondsLeft(msg.retryAt);
  const who = PROVIDER_NAMES[msg.errorProvider ?? 'groq'] ?? msg.errorProvider ?? 'The provider';
  if (msg.errorCode && KEY_ERROR_TITLES[msg.errorCode]) {
    const limit = msg.errorCode === 'free_limit'; // a daily limit, not a fault
    return (
      <Alert variant={limit ? 'default' : 'destructive'} className="mt-1">
        {limit ? <Clock /> : <KeyRound />}
        <AlertTitle>{KEY_ERROR_TITLES[msg.errorCode]}</AlertTitle>
        <AlertDescription>
          <p>{msg.error}</p>
          <div className="mt-2 flex flex-wrap gap-2">
            <SwitchButton offer={switchTo} />
            {onSettings && (
              <Button variant="outline" size="sm" className="text-foreground" onClick={onSettings}>
                <KeyRound />
                {msg.errorCode === 'free_limit' ? 'Use your own key' : 'Fix in Settings'}
              </Button>
            )}
            {onRetry && !limit && (
              <Button variant="ghost" size="sm" className="text-foreground" onClick={onRetry}>
                <RotateCw />
                Try again
              </Button>
            )}
          </div>
        </AlertDescription>
      </Alert>
    );
  }
  if (msg.errorCode === 'rate_limited') {
    const daily = (msg.retryAfterS ?? 0) > 120;
    return (
      <Alert className="mt-1">
        <Clock />
        <AlertTitle>{daily ? `${who}'s daily limit is used up for now` : `${who}'s per-minute limit reached`}</AlertTitle>
        <AlertDescription>
          <p>
            {daily ? "It refills gradually. A backup model from another provider (Settings) answers while it's used up. " : ''}
            {left ? (
              <>
                You can try again in <span className="font-medium text-foreground tabular-nums">{clock(left)}</span>.
              </>
            ) : (
              'You can try again now.'
            )}
          </p>
          <div className="mt-2 flex flex-wrap gap-2">
            <SwitchButton offer={switchTo} />
            {onRetry && (
              <Button variant="outline" size="sm" disabled={!!left} onClick={onRetry}>
                <RotateCw />
                Try again
              </Button>
            )}
          </div>
        </AlertDescription>
      </Alert>
    );
  }
  return (
    <Alert variant="destructive" className="mt-1">
      <AlertCircle />
      <AlertTitle>Couldn't answer</AlertTitle>
      <AlertDescription>
        <p>{msg.error}</p>
        <div className="mt-2 flex flex-wrap gap-2">
          <SwitchButton offer={switchTo} />
          {onRetry && (
            <Button variant="outline" size="sm" className="text-foreground" onClick={onRetry}>
              <RotateCw />
              Try again
            </Button>
          )}
        </div>
      </AlertDescription>
    </Alert>
  );
}
