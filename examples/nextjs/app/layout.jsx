export default function Layout({ children }) {
  return (
    <html lang="en">
      <head>
        <script defer src="/_a/b.js" />
      </head>
      <body>{children}</body>
    </html>
  );
}
