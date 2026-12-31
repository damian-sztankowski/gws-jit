interface AnimatedLogoProps {
  size?: number;
  className?: string;
}

export default function AnimatedLogo({ size = 24, className = '' }: AnimatedLogoProps) {
  return (
    <span
      className={className}
      style={{
        width: size,
        height: size,
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        flexShrink: 0
      }}
      aria-hidden="true"
    >
      <svg
        viewBox="0 0 28 28"
        width={size}
        height={size}
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
      >
        <rect width="28" height="28" rx="6" fill="var(--cta-bg)" />
        <path
          d="M14 5.75L20.75 8.8V14.1C20.75 18.45 17.85 21.8 14 23C10.15 21.8 7.25 18.45 7.25 14.1V8.8L14 5.75Z"
          stroke="var(--cta-fg)"
          strokeWidth="1.75"
          strokeLinejoin="round"
        />
        <circle cx="14" cy="13.75" r="1.9" fill="var(--cta-fg)" />
        <path
          d="M14 15.65V18.5"
          stroke="var(--cta-fg)"
          strokeWidth="1.75"
          strokeLinecap="round"
        />
      </svg>
    </span>
  );
}
