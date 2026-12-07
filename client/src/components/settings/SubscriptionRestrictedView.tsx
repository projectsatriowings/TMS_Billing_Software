import React from 'react';
import { Lock, ArrowUpRight } from 'lucide-react';

interface Props {
  featureName?: string;
  planName?: string;
  reason?: string;
  onManageSubscription?: () => void;
}

export const SubscriptionRestrictedView: React.FC<Props> = ({
  featureName = 'This feature',
  planName = 'your current plan',
  reason,
  onManageSubscription,
}) => {
  return (
    <div
      className="card"
      style={{
        background: '#ffffff',
        border: '1px solid #e2e8f0',
        borderRadius: '16px',
        padding: '2.5rem 2rem',
        textAlign: 'center',
        maxWidth: '560px',
        margin: '2rem auto',
      }}
    >
      <div
        style={{
          width: '52px',
          height: '52px',
          borderRadius: '14px',
          background: '#fef3c7',
          color: '#b45309',
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          marginBottom: '1rem',
        }}
      >
        <Lock size={24} />
      </div>
      <h3 style={{ margin: '0 0 0.5rem', fontSize: '1.15rem', fontWeight: 800, color: '#0f172a' }}>
        {featureName} Requires Plan Access
      </h3>
      <p style={{ margin: '0 0 1.25rem', fontSize: '0.88rem', color: '#64748b', lineHeight: 1.55 }}>
        {reason || `${featureName} is not unlocked under ${planName}. Upgrade or verify your subscription to enable it.`}
      </p>
      {onManageSubscription && (
        <button type="button" className="btn btn-primary" onClick={onManageSubscription}>
          <ArrowUpRight size={15} /> View My Subscription
        </button>
      )}
    </div>
  );
};
