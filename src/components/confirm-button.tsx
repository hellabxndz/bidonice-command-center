"use client";
import { buttonClass } from "./ui";

/** Submit button that asks for confirmation before sending a consequential form. */
export function ConfirmButton({ children, message, variant = "primary", name, value }: { children: React.ReactNode; message: string; variant?: keyof typeof buttonClass; name?: string; value?: string }) {
  return (
    <button
      type="submit"
      name={name}
      value={value}
      className={buttonClass[variant]}
      onClick={(e) => {
        if (!window.confirm(message)) e.preventDefault();
      }}
    >
      {children}
    </button>
  );
}
