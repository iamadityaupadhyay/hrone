'use client';

import { useState, useEffect, useRef, Suspense } from 'react';
import { useSearchParams } from 'next/navigation';
import {
  CreditCard,
  CheckCircle2,
  Copy,
  ArrowRight,
  Sparkles,
  RefreshCw,
  AlertCircle,
  Download,
  Upload,
  Image as ImageIcon,
  X,
} from 'lucide-react';

import { ALL_PLANS, PAYMENT_CONFIG, resolvePlan } from '@/lib/config/plans';

interface GatewayData {
  upiId: string;
  upiName: string;
  amount: number;
  planType: string;
  planName: string;
  note: string;
  upiUri: string;
  qrDataUrl: string;
  sliceQrUrl?: string;
}

interface EmployeeInfo {
  id: number;
  name: string;
  username: string;
  mobileNumber?: string;
}

function PaymentCheckoutContent() {
  const searchParams = useSearchParams();
  const empParam = searchParams.get('emp') || searchParams.get('id') || '';
  const initialPlan = searchParams.get('plan') === '99' ? 99 : 149;

  const [selectedPlan, setSelectedPlan] = useState<99 | 149>(initialPlan);
  const [empInput, setEmpInput] = useState(empParam);
  const [loading, setLoading] = useState(true);
  const [gatewayData, setGatewayData] = useState<GatewayData | null>(null);
  const [employee, setEmployee] = useState<EmployeeInfo | null>(null);

  const [copied, setCopied] = useState(false);
  const [utrInput, setUtrInput] = useState('');
  const [screenshotDataUrl, setScreenshotDataUrl] = useState<string | null>(null);
  const [screenshotName, setScreenshotName] = useState<string>('');
  const [compressingImage, setCompressingImage] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submittedSuccess, setSubmittedSuccess] = useState(false);

  async function compressImageToDataUrl(file: File): Promise<string> {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error('Failed to read image file'));
      reader.onload = () => {
        const img = new Image();
        img.onerror = () => reject(new Error('Invalid image file'));
        img.onload = () => {
          const maxWidth = 1000;
          const scale = img.width > maxWidth ? maxWidth / img.width : 1;
          const width = Math.round(img.width * scale);
          const height = Math.round(img.height * scale);

          const canvas = document.createElement('canvas');
          canvas.width = width;
          canvas.height = height;
          const ctx = canvas.getContext('2d');
          if (!ctx) {
            reject(new Error('Could not process image in browser'));
            return;
          }
          ctx.drawImage(img, 0, 0, width, height);
          const jpegDataUrl = canvas.toDataURL('image/jpeg', 0.78);
          resolve(jpegDataUrl);
        };
        img.src = String(reader.result);
      };
      reader.readAsDataURL(file);
    });
  }

  async function handleFileSelect(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;

    if (!file.type.startsWith('image/')) {
      setSubmitError('Please upload an image screenshot (JPG, PNG, etc.).');
      return;
    }

    setSubmitError(null);
    setCompressingImage(true);
    try {
      const compressed = await compressImageToDataUrl(file);
      setScreenshotDataUrl(compressed);
      setScreenshotName(file.name);
    } catch (err: unknown) {
      setSubmitError(err instanceof Error ? err.message : 'Failed to process screenshot');
    } finally {
      setCompressingImage(false);
    }
  }

  // Load Gateway Details
  useEffect(() => {
    setLoading(true);
    fetch(`/api/pay?emp=${encodeURIComponent(empInput)}&plan=${selectedPlan}`)
      .then((res) => res.json())
      .then((data) => {
        if (data.success) {
          setGatewayData(data.gateway);
          setEmployee(data.employee);
        }
      })
      .catch((err) => console.error('Failed to load gateway:', err))
      .finally(() => setLoading(false));
  }, [selectedPlan, empInput]);

  function handleCopyUpi() {
    if (!gatewayData?.upiId) return;
    navigator.clipboard.writeText(gatewayData.upiId);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }

  async function handleSubmitProof(e: React.FormEvent) {
    e.preventDefault();
    const cleanUtr = utrInput.trim();
    if (!screenshotDataUrl && cleanUtr.length < 6) {
      setSubmitError('Please upload your payment screenshot.');
      return;
    }

    setSubmitting(true);
    setSubmitError(null);

    try {
      const res = await fetch('/api/pay', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          employeeId: employee?.id || (empInput ? Number(empInput) || null : null),
          plan: resolvePlan(selectedPlan).id,
          amount: resolvePlan(selectedPlan).price,
          utr: cleanUtr || undefined,
          screenshotDataUrl: screenshotDataUrl || undefined,
          senderName: employee?.name || 'Web Checkout',
        }),
      });

      const data = await res.json();
      if (!data.success) {
        throw new Error(data.error || 'Failed to submit payment reference');
      }

      setSubmittedSuccess(true);
    } catch (err: unknown) {
      setSubmitError(err instanceof Error ? err.message : 'Error submitting payment');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="min-h-screen bg-zinc-950 text-zinc-100 flex flex-col font-sans antialiased selection:bg-purple-900 selection:text-white">
      {/* Top Header */}
      <header className="border-b border-zinc-800/80 bg-zinc-950/80 backdrop-blur-md sticky top-0 z-40">
        <div className="max-w-5xl mx-auto px-4 h-15 flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="h-9 w-9 rounded-xl bg-purple-500/10 border border-purple-500/30 flex items-center justify-center text-purple-400 shadow-sm">
              <CreditCard className="w-5 h-5" />
            </div>
            <div>
              <h1 className="text-sm font-bold text-white tracking-tight flex items-center gap-2">
                HROne Gateway <span className="text-[10px] text-zinc-400 font-mono font-normal">SECURE CHECKOUT</span>
              </h1>
              <p className="text-[11px] text-zinc-400">Official Attendance Subscription Portal</p>
            </div>
          </div>

          <div className="text-xs text-zinc-400 font-mono hidden sm:block">
            Manual Verification
          </div>
        </div>
      </header>

      {/* Main Container */}
      <main className="max-w-5xl mx-auto px-4 py-8 flex-1 w-full">
        {submittedSuccess ? (
          /* Success Screen */
          <div className="max-w-md mx-auto p-8 rounded-2xl bg-zinc-900 border border-zinc-800 text-center shadow-2xl space-y-4 animate-in zoom-in-95">
            <div className="h-16 w-16 mx-auto rounded-full bg-emerald-500/10 border border-emerald-500/30 flex items-center justify-center text-emerald-400">
              <CheckCircle2 className="w-10 h-10" />
            </div>
            <div>
              <h2 className="text-xl font-bold text-white">Payment Proof Uploaded!</h2>
              <p className="text-xs text-zinc-400 mt-1 leading-relaxed">
                Thank you! Your payment proof has been received. We will verify it manually and activate your subscription shortly.
              </p>
            </div>

            {screenshotDataUrl && (
              <div className="p-2 rounded-xl bg-zinc-950/80 border border-zinc-800">
                <img
                  src={screenshotDataUrl}
                  alt="Uploaded payment screenshot"
                  className="max-h-48 mx-auto rounded-lg object-contain"
                />
              </div>
            )}

            <div className="p-4 rounded-xl bg-zinc-950/60 border border-zinc-800 text-left text-xs space-y-1.5 font-mono">
              <div className="flex justify-between">
                <span className="text-zinc-500">Plan:</span>
                <span className="text-zinc-200 font-bold">{resolvePlan(selectedPlan).name} ({resolvePlan(selectedPlan).durationLabel})</span>
              </div>
              <div className="flex justify-between">
                <span className="text-zinc-500">Amount Paid:</span>
                <span className="text-emerald-400 font-bold">₹{selectedPlan}.00</span>
              </div>
              {employee && (
                <div className="flex justify-between">
                  <span className="text-zinc-500">Employee:</span>
                  <span className="text-zinc-200">{employee.name}</span>
                </div>
              )}
            </div>

            <p className="text-[11px] text-zinc-500">
              You will receive a confirmation message directly on WhatsApp once approved.
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 items-start">
            {/* Left Column: Plan Selection & Employee Info (7 cols) */}
            <div className="lg:col-span-7 space-y-6">
              {/* Employee Identification Card */}
              <div className="p-5 rounded-2xl bg-zinc-900/70 border border-zinc-800 shadow-lg space-y-3">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-zinc-400 uppercase tracking-wider">
                    Employee Details
                  </span>
                  {employee && (
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-mono bg-emerald-500/10 border border-emerald-500/25 text-emerald-400">
                      ● Verified Account
                    </span>
                  )}
                </div>

                {employee ? (
                  <div className="flex items-center gap-3 p-3 rounded-xl bg-zinc-950/60 border border-zinc-800">
                    <div className="h-10 w-10 rounded-xl bg-purple-500/10 border border-purple-500/25 flex items-center justify-center font-bold text-purple-400 font-mono text-sm">
                      {employee.name.slice(0, 2).toUpperCase()}
                    </div>
                    <div className="flex-1 min-w-0">
                      <div className="font-semibold text-sm text-zinc-100 truncate">{employee.name}</div>
                      <div className="text-xs font-mono text-zinc-400">
                        ID: #{employee.id} {employee.username ? `• ${employee.username}` : ''}
                      </div>
                    </div>
                  </div>
                ) : (
                  <div>
                    <label className="block text-xs text-zinc-400 mb-1">
                      Enter Employee ID or Mobile Number
                    </label>
                    <input
                      type="text"
                      placeholder="e.g. 102 or E1885"
                      value={empInput}
                      onChange={(e) => setEmpInput(e.target.value)}
                      className="w-full px-3 py-2 rounded-xl bg-zinc-950/80 border border-zinc-700 text-sm text-zinc-100 placeholder-zinc-500 focus:outline-none focus:border-purple-500"
                    />
                  </div>
                )}
              </div>

              {/* Tier Selection - Dynamically rendered from ALL_PLANS */}
              <div className="space-y-3">
                <h2 className="text-xs font-semibold text-zinc-400 uppercase tracking-wider">
                  Select Your Plan
                </h2>

                {ALL_PLANS.map((plan) => (
                  <div
                    key={plan.id}
                    onClick={() => setSelectedPlan(plan.price as 99 | 149)}
                    className={`p-5 rounded-2xl border cursor-pointer transition-all relative ${
                      selectedPlan === plan.price
                        ? 'bg-purple-950/20 border-purple-500/50 shadow-md ring-1 ring-purple-500/30'
                        : 'bg-zinc-900/60 border-zinc-800 hover:border-zinc-700'
                    }`}
                  >
                    {plan.isPopular && (
                      <div className="absolute -top-2.5 right-4 px-2 py-0.5 rounded-full text-[10px] font-bold font-mono bg-purple-500 text-white shadow-sm flex items-center gap-1">
                        <Sparkles className="w-3 h-3" /> BEST VALUE • SAVE 50%
                      </div>
                    )}

                    <div className="flex items-start justify-between">
                      <div>
                        <div className="flex items-center gap-2">
                          <span className="font-bold text-base text-zinc-100">{plan.name}</span>
                        </div>
                        <p className="text-xs text-zinc-400 mt-1">{plan.tagline}</p>
                      </div>
                      <div className="text-right">
                        <div className="text-xl font-bold font-mono text-purple-400">₹{plan.price}</div>
                        <span className="text-[11px] text-purple-300 font-mono font-medium">for {plan.durationLabel}</span>
                      </div>
                    </div>

                    <ul className="mt-3 pt-3 border-t border-zinc-800/80 text-xs text-zinc-300 space-y-1.5">
                      {plan.features.map((feat, idx) => (
                        <li key={idx} className="flex items-center gap-2">
                          <CheckCircle2 className="w-3.5 h-3.5 text-purple-400 shrink-0" />
                          <span>{feat}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                ))}
              </div>
            </div>

            {/* Right Column: Payment Gateway Interactive Console (5 cols) */}
            <div className="lg:col-span-5 space-y-4">
              <div className="p-6 rounded-2xl bg-zinc-900 border border-zinc-800 shadow-2xl space-y-5">
                <div className="flex items-center justify-between pb-3 border-b border-zinc-800">
                  <span className="text-xs font-semibold text-zinc-400 uppercase tracking-wider">
                    Scan & Pay with UPI
                  </span>
                  <span className="font-mono text-sm font-bold text-emerald-400">₹{selectedPlan}.00</span>
                </div>

                {/* QR Code Container - Official Slice QR */}
                <div className="flex flex-col items-center justify-center p-4 rounded-xl bg-white text-zinc-950 shadow-inner space-y-2">
                  {loading ? (
                    <div className="h-64 flex items-center justify-center text-zinc-400">
                      <RefreshCw className="w-6 h-6 animate-spin" />
                    </div>
                  ) : (
                    <>
                      <img
                        src={gatewayData?.sliceQrUrl || PAYMENT_CONFIG.qrPublicPath}
                        alt="Official Slice UPI QR Code"
                        className="w-60 max-h-72 rounded-lg object-contain"
                      />
                      <div className="text-[11px] text-zinc-700 font-mono font-semibold text-center">
                        Pay ₹{selectedPlan} ({resolvePlan(selectedPlan).durationLabel})
                      </div>
                    </>
                  )}
                </div>

                {/* 1-Click Download Official Slice QR for Gallery Scan */}
                <a
                  href={gatewayData?.sliceQrUrl || PAYMENT_CONFIG.qrPublicPath}
                  download="HROne-Slice-Payment-QR.jpg"
                  className="w-full py-2.5 rounded-xl bg-zinc-800 hover:bg-zinc-700 border border-zinc-700 text-zinc-100 font-semibold text-xs flex items-center justify-center gap-2 transition-colors"
                >
                  <Download className="w-4 h-4 text-purple-400" />
                  <span>Save / Download Slice QR Image</span>
                </a>

                {/* UPI Details Bar */}
                {gatewayData && (
                  <div className="p-3 rounded-xl bg-zinc-950/60 border border-zinc-800 flex items-center justify-between text-xs font-mono">
                    <div className="min-w-0 pr-2">
                      <div className="text-[10px] text-zinc-500">UPI ID:</div>
                      <div className="text-zinc-200 font-bold truncate">{gatewayData.upiId}</div>
                    </div>
                    <button
                      type="button"
                      onClick={handleCopyUpi}
                      className="px-2.5 py-1.5 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-300 text-xs flex items-center gap-1 transition-colors shrink-0"
                    >
                      <Copy className="w-3 h-3" />
                      <span>{copied ? 'Copied!' : 'Copy'}</span>
                    </button>
                  </div>
                )}

                {/* Payment Screenshot Upload Form */}
                <form onSubmit={handleSubmitProof} className="pt-3 border-t border-zinc-800 space-y-3">
                  <div>
                    <label className="block text-xs font-semibold text-zinc-200 mb-1.5">
                      Upload Payment Screenshot
                    </label>
                    <input
                      ref={fileInputRef}
                      type="file"
                      accept="image/*"
                      onChange={handleFileSelect}
                      className="hidden"
                    />

                    {screenshotDataUrl ? (
                      <div className="relative rounded-xl border border-emerald-500/40 bg-zinc-950/80 p-2.5 space-y-2">
                        <div className="flex items-center justify-between gap-2 text-xs">
                          <span className="flex items-center gap-1.5 text-emerald-400 font-medium truncate">
                            <ImageIcon className="w-3.5 h-3.5 shrink-0" />
                            <span className="truncate">{screenshotName || 'Payment Screenshot'}</span>
                          </span>
                          <button
                            type="button"
                            onClick={() => {
                              setScreenshotDataUrl(null);
                              setScreenshotName('');
                              if (fileInputRef.current) fileInputRef.current.value = '';
                            }}
                            className="p-1 rounded-md text-zinc-400 hover:text-rose-400 hover:bg-zinc-800 transition-colors"
                            title="Remove screenshot"
                          >
                            <X className="w-3.5 h-3.5" />
                          </button>
                        </div>
                        <img
                          src={screenshotDataUrl}
                          alt="Payment screenshot preview"
                          className="w-full max-h-48 rounded-lg object-contain bg-zinc-900"
                        />
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => fileInputRef.current?.click()}
                        disabled={compressingImage}
                        className="w-full py-5 px-4 rounded-xl border-2 border-dashed border-zinc-700 hover:border-purple-500/60 bg-zinc-950/60 hover:bg-zinc-950 text-zinc-300 flex flex-col items-center justify-center gap-1.5 transition-all cursor-pointer disabled:opacity-50"
                      >
                        {compressingImage ? (
                          <RefreshCw className="w-5 h-5 text-purple-400 animate-spin" />
                        ) : (
                          <Upload className="w-5 h-5 text-purple-400" />
                        )}
                        <span className="text-xs font-semibold">
                          {compressingImage ? 'Processing image...' : 'Tap to Upload Payment Screenshot'}
                        </span>
                        <span className="text-[10px] text-zinc-500">
                          JPG, PNG screenshot from GPay / PhonePe / Paytm / Slice
                        </span>
                      </button>
                    )}
                  </div>

                  <div>
                    <label className="block text-[11px] font-medium text-zinc-400 mb-1">
                      UTR / Ref No (Optional)
                    </label>
                    <input
                      type="text"
                      placeholder="Optional — leave blank if uploading screenshot"
                      value={utrInput}
                      onChange={(e) => setUtrInput(e.target.value)}
                      className="w-full px-3 py-2 rounded-xl bg-zinc-950 border border-zinc-700 text-xs font-mono text-zinc-100 placeholder-zinc-600 focus:outline-none focus:border-purple-500"
                    />
                  </div>

                  {submitError && (
                    <div className="p-2.5 rounded-lg bg-rose-500/10 border border-rose-500/25 flex items-center gap-2 text-xs text-rose-300">
                      <AlertCircle className="w-4 h-4 shrink-0 text-rose-400" />
                      <span>{submitError}</span>
                    </div>
                  )}

                  <button
                    type="submit"
                    disabled={submitting || compressingImage || (!screenshotDataUrl && utrInput.trim().length < 6)}
                    className="w-full py-2.5 rounded-xl bg-purple-600 hover:bg-purple-500 text-white font-semibold text-xs flex items-center justify-center gap-1.5 shadow-md transition-all disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    {submitting ? (
                      <>
                        <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                        <span>Uploading...</span>
                      </>
                    ) : (
                      <>
                        <span>Submit Payment Proof</span>
                        <ArrowRight className="w-3.5 h-3.5" />
                      </>
                    )}
                  </button>
                </form>
              </div>
            </div>
          </div>
        )}
      </main>
    </div>
  );
}

export default function PaymentGatewayPage() {
  return (
    <Suspense
      fallback={
        <div className="min-h-screen bg-zinc-950 text-zinc-400 flex items-center justify-center font-mono text-xs">
          Loading HROne Gateway...
        </div>
      }
    >
      <PaymentCheckoutContent />
    </Suspense>
  );
}

