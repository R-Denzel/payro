import { ChevronDown } from "lucide-react";
import { getCountry, NEARBY_COUNTRIES, OTHER_COUNTRIES, splitInternational } from "@/lib/phone";

type Props = {
  id?: string;
  country: string;
  onCountryChange: (iso: string) => void;
  value: string;
  onChange: (value: string) => void;
  onEnter?: () => void;
  autoFocus?: boolean;
  compact?: boolean;
};

/** Phone field with a country code picker. Pasting a full +number picks its country. */
export function PhoneInput({
  id,
  country,
  onCountryChange,
  value,
  onChange,
  onEnter,
  autoFocus,
  compact,
}: Props) {
  const selected = getCountry(country);

  const handleChange = (next: string) => {
    // Only for a pasted or autofilled number: while typing "+2..." the code is still incomplete.
    const split = next.length - value.length > 1 ? splitInternational(next, country) : null;
    if (split) onCountryChange(split.iso);
    onChange(split ? split.national : next);
  };

  return (
    <div
      className={`flex min-w-0 flex-1 items-center border border-border bg-surface focus-within:border-primary ${
        compact
          ? "h-11 gap-2 rounded-xl px-3"
          : "h-14 gap-3 rounded-2xl px-4 focus-within:ring-4 focus-within:ring-primary/10"
      }`}
    >
      <div className="relative flex shrink-0 items-center gap-1.5 self-stretch border-r border-border pr-2 focus-within:text-primary">
        <span className={compact ? "text-base" : "text-xl"} aria-hidden>
          {selected.flag}
        </span>
        <span className="text-sm font-semibold" aria-hidden>
          +{selected.dial}
        </span>
        <ChevronDown className="h-4 w-4 text-muted-foreground" aria-hidden />
        {/* The native picker sits invisibly on top: searchable by typing, full screen on phones. */}
        <select
          aria-label="Country code"
          value={selected.iso}
          onChange={(e) => onCountryChange(e.target.value)}
          className="absolute inset-0 h-full w-full cursor-pointer text-base opacity-0"
        >
          {[NEARBY_COUNTRIES, OTHER_COUNTRIES].map((list, i) => (
            <optgroup key={i} label={i === 0 ? "East Africa and nearby" : "All other countries"}>
              {list.map((c) => (
                <option key={c.iso} value={c.iso}>
                  {c.name} (+{c.dial})
                </option>
              ))}
            </optgroup>
          ))}
        </select>
      </div>
      <input
        id={id}
        autoFocus={autoFocus}
        value={value}
        onChange={(e) => handleChange(e.target.value)}
        onKeyDown={(e) => e.key === "Enter" && onEnter?.()}
        placeholder={selected.iso === "KE" ? "712 345 678" : "Phone number"}
        inputMode="tel"
        autoComplete="tel"
        aria-label="Phone number"
        className={`min-w-0 flex-1 bg-transparent font-medium outline-none placeholder:text-muted-foreground/60 ${
          compact ? "text-sm" : "text-[15px]"
        }`}
      />
    </div>
  );
}
