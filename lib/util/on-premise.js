import {BlockList, isIPv6} from 'node:net'
import process from 'node:process'

/**
 * Public IP addresses (or CIDR ranges) of the coworking places,
 * comma-separated, e.g. `ON_PREMISE_IPS=203.0.113.42,2001:db8:1234::/56`
 */
const onPremiseIps = new BlockList()

for (const entry of (process.env.ON_PREMISE_IPS || '').split(',').map(ip => ip.trim()).filter(Boolean)) {
  const [address, prefix] = entry.split('/')
  const type = isIPv6(address) ? 'ipv6' : 'ipv4'

  if (prefix) {
    onPremiseIps.addSubnet(address, Number(prefix), type)
  } else {
    onPremiseIps.addAddress(address, type)
  }
}

export function isOnPremiseIp(ip = '') {
  // IPv4 addresses may be reported as IPv4-mapped IPv6 addresses
  const address = ip.replace(/^::ffff:/, '')
  return onPremiseIps.check(address, isIPv6(address) ? 'ipv6' : 'ipv4')
}
