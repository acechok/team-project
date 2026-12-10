/** Static asset imports (brand mark PNG) resolve to URLs at bundle time. */
declare module '*.png' {
  const src: string
  export default src
}
