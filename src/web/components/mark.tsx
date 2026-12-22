/** The SnakeDen mark, in the colour of the text around it. `icons/mark.svg` is the same drawing. */
export function Mark({ className }: { className?: string }) {
  return (
    <svg viewBox="2.6 2.8 24.8 24.8" className={className} aria-hidden>
      <path
        fill="none"
        stroke="currentColor"
        strokeWidth="4.4"
        strokeLinecap="round"
        d="M17.5 18A3.4 3.4 0 0 0 10.7 18A6.7 6.7 0 0 0 24.1 18A10 10 0 0 0 14.1 8"
      />
      <path
        fill="currentColor"
        fillRule="evenodd"
        d="M14.6 5.8C12.8 4.3 11 3.7 8.8 3.7 5.6 3.7 3.4 5.7 3.4 8.1c0 1.9 1.5 3.1 3.6 3.1h3.4c1.7 0 2.9-.4 4.2-1zM8.6 5.9a1.25 1.25 0 1 1 0 2.5 1.25 1.25 0 0 1 0-2.5z"
      />
    </svg>
  );
}
