export interface Progress {
  count: number;
  index: number;
  ariaLabel: string;
  label: (index: number, count: number) => string;
}

export default function ProgressDots({ dots }: { dots: Progress }) {
  return (
    <ol className="gw-dots" aria-label={dots.ariaLabel} style={{ '--i': dots.index }}>
      {Array.from({ length: dots.count }, (_, index) => (
        <li
          key={index}
          className={`gw-dot${index < dots.index ? ' is-done' : ''}`}
          aria-current={index === dots.index ? 'step' : undefined}
        >
          <span className="gw-dot-label">{dots.label(index + 1, dots.count)}</span>
        </li>
      ))}
    </ol>
  );
}
