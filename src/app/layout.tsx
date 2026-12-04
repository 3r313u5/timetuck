import type { Metadata } from "next";
import { JetBrains_Mono, Space_Grotesk } from "next/font/google";
import "./globals.css";

const display = Space_Grotesk({ subsets: ["latin"], variable: "--display", display: "swap" });
const mono = JetBrains_Mono({ subsets: ["latin"], variable: "--mono", display: "swap" });
export const metadata: Metadata = {
  title: "TimeTuck · Agenda personal",
  description: "Tu agenda diaria y semanal, con tareas, eventos y control de zonas horarias.",
  applicationName: "TimeTuck",
  appleWebApp: { capable: true, title: "TimeTuck" },
  icons: {
    icon: "/mark.svg",
    apple: { url: "/apple-touch-icon.png", sizes: "180x180", type: "image/png" },
  },
};
const themeScript = "try{document.documentElement.dataset.theme=localStorage.getItem('timetuck.theme')==='light'?'light':'dark'}catch{document.documentElement.dataset.theme='dark'}";
export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <html lang="es" data-theme="dark" suppressHydrationWarning className={display.variable + " " + mono.variable}>
    <head><script dangerouslySetInnerHTML={{ __html: themeScript }} /></head>
    <body>{children}</body>
  </html>;
}
