import React from 'react';
import { Shield, Users, CheckCircle2, Building2 } from 'lucide-react';
import { Button } from '../components/ui/Button';
import { Card } from '../components/ui/Card';

interface AboutPageProps {
  onNavigate: (path: string) => void;
}

const STEPS: Array<[string, string]> = [
  ['Submit', 'Describe the concern and choose a category. No account is needed.'],
  ['Save your code', 'You receive a private tracking code. It is shown once, so keep it safe.'],
  ['Follow up', 'Use the code to see the status and exchange messages with the committee.'],
  ['Outcome', 'The committee reviews, resolves and closes the case within its deadline.'],
];

export const AboutPage: React.FC<AboutPageProps> = ({ onNavigate }) => {
  return (
    <div className="max-w-4xl mx-auto px-4 sm:px-6 py-10 space-y-8">
      {/* Header */}
      <div className="text-center space-y-3">
        <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-blue-50 border border-blue-100 text-blue-700 text-xs font-medium">
          <Building2 className="w-3.5 h-3.5 text-blue-600" aria-hidden="true" />
          <span>Privacy & Accountability</span>
        </div>
        <h1 className="text-3xl sm:text-4xl font-bold text-slate-900 tracking-tight text-balance">
          About CaseBridge
        </h1>
        <p className="text-sm sm:text-base text-slate-600 max-w-2xl mx-auto leading-relaxed">
          CaseBridge is an anonymous complaint and case system for a university. Students report a concern without giving their identity, and a review committee handles it through a clear, recorded process.
        </p>
      </div>

      {/* Who it is for / anonymity / accountability */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-5">
        <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-2 shadow-2xs">
          <div className="w-8 h-8 rounded-lg bg-blue-50 text-blue-600 flex items-center justify-center">
            <Users className="w-4 h-4" aria-hidden="true" />
          </div>
          <h2 className="font-semibold text-sm text-slate-900">Who it is for</h2>
          <p className="text-xs text-slate-600 leading-relaxed">
            Students who want to report harassment, bullying, unfair treatment or another campus concern, and the committee members, committee lead and administrator who review those reports.
          </p>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-2 shadow-2xs">
          <div className="w-8 h-8 rounded-lg bg-blue-50 text-blue-600 flex items-center justify-center">
            <Shield className="w-4 h-4" aria-hidden="true" />
          </div>
          <h2 className="font-semibold text-sm text-slate-900">How anonymity is protected</h2>
          <p className="text-xs text-slate-600 leading-relaxed">
            No name, student ID, email or phone number is asked for, and there is no student account. Your only key is the tracking code. The system keeps a one-way fingerprint of that code, not the code itself, and staff see a separate case reference.
          </p>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-2 shadow-2xs">
          <div className="w-8 h-8 rounded-lg bg-blue-50 text-blue-600 flex items-center justify-center">
            <CheckCircle2 className="w-4 h-4" aria-hidden="true" />
          </div>
          <h2 className="font-semibold text-sm text-slate-900">Accountable handling</h2>
          <p className="text-xs text-slate-600 leading-relaxed">
            Only signed-in committee staff can open cases, each role sees only what it is allowed to, every case has a response deadline, and important actions are kept in an audit record.
          </p>
        </div>
      </div>

      {/* Main steps */}
      <Card className="space-y-4">
        <h2 className="text-lg font-bold text-slate-900 tracking-tight">How it works</h2>
        <ol className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          {STEPS.map(([title, text], index) => (
            <li key={title} className="bg-slate-50 border border-slate-200 rounded-lg p-4 space-y-1.5">
              <div className="text-xs font-bold text-blue-700">Step {index + 1}</div>
              <h3 className="text-sm font-semibold text-slate-900">{title}</h3>
              <p className="text-xs text-slate-600 leading-relaxed">{text}</p>
            </li>
          ))}
        </ol>
      </Card>

      {/* Action CTA */}
      <div className="flex flex-col sm:flex-row items-center justify-center gap-3 pt-2">
        <Button variant="primary" size="md" onClick={() => onNavigate('/submit')}>
          Submit a Case
        </Button>
        <Button variant="secondary" size="md" onClick={() => onNavigate('/how-it-works')}>
          View Review Timeline
        </Button>
      </div>
    </div>
  );
};
