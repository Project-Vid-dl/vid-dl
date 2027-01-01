//! Application-scoped adapter discovery and loopback-only SOCKS5 routing.
//! Routes are selected round-robin; capacity-aware scheduling is a later milestone.

use socket2::{Domain, Protocol, Socket, Type};
use std::{
    collections::HashSet,
    io::{self, Read, Write},
    net::{IpAddr, Shutdown, SocketAddr, TcpListener, TcpStream, ToSocketAddrs},
    process::Command,
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc, Mutex,
    },
    thread::{self, JoinHandle},
    time::Duration,
};

#[derive(Clone, Debug, serde::Serialize)]
pub(crate) struct NetworkAdapter {
    pub(crate) name: String,
    pub(crate) ip: String,
    pub(crate) interface_index: u32,
    pub(crate) hardware_interface: bool,
}

#[derive(Default)]
struct NetworkProxyState {
    enabled: bool,
    selected_names: Vec<String>,
    active_names: Vec<String>,
    proxy: Option<Socks5Proxy>,
    unavailable_error: Option<String>,
}

#[derive(Clone, Default)]
pub(crate) struct NetworkProxyManager {
    state: Arc<Mutex<NetworkProxyState>>,
}

impl NetworkProxyManager {
    pub(crate) fn configure(
        &self,
        enabled: bool,
        adapter_names: Vec<String>,
        external_proxy_enabled: bool,
    ) -> Result<Option<String>, String> {
        if !enabled {
            let mut state = self
                .state
                .lock()
                .map_err(|error| format!("Could not access network proxy state: {error}"))?;
            state.enabled = false;
            state.selected_names.clear();
            state.active_names.clear();
            state.unavailable_error = None;
            state.proxy = None;
            return Ok(None);
        }
        if external_proxy_enabled {
            return Err(
                "Multi-Network cannot be combined with the custom proxy setting.".to_string(),
            );
        }
        if adapter_names.len() < 2 {
            return Err("Select at least two active adapters for Multi-Network.".to_string());
        }
        let mut unique_names = HashSet::new();
        if adapter_names
            .iter()
            .any(|name| name.trim().is_empty() || !unique_names.insert(name))
        {
            return Err("The selected network adapter list is invalid.".to_string());
        }

        let mut state = self
            .state
            .lock()
            .map_err(|error| format!("Could not access network proxy state: {error}"))?;
        if state.enabled
            && state.active_names == adapter_names
            && state.proxy.is_some()
            && state.unavailable_error.is_none()
        {
            return Ok(state
                .proxy
                .as_ref()
                .map(|proxy| format!("socks5://127.0.0.1:{}", proxy.local_addr().port())));
        }

        let adapters = discover_adapters()?;
        let mut routes = Vec::with_capacity(adapter_names.len());
        for name in &adapter_names {
            let adapter = adapters
                .iter()
                .find(|adapter| adapter.name == *name)
                .ok_or_else(|| format!("Selected network adapter '{name}' is not connected."))?;
            if !adapter.hardware_interface {
                return Err(format!(
                    "Selected adapter '{name}' is not an eligible physical network adapter."
                ));
            }
            let source_address = adapter.ip.parse::<IpAddr>().map_err(|error| {
                format!("Adapter '{name}' reported an invalid source address: {error}")
            })?;
            routes.push(AdapterRoute {
                source_address,
                interface_index: if cfg!(target_os = "windows") {
                    Some(adapter.interface_index)
                } else {
                    None
                },
            });
        }

        let proxy = Socks5Proxy::start(SocketAddr::from(([127, 0, 0, 1], 0)), routes)
            .map_err(|error| format!("Could not start the Multi-Network proxy: {error}"))?;
        let proxy_url = format!("socks5://127.0.0.1:{}", proxy.local_addr().port());
        state.enabled = true;
        state.selected_names = adapter_names.clone();
        state.active_names = adapter_names;
        state.proxy = Some(proxy);
        state.unavailable_error = None;
        Ok(Some(proxy_url))
    }

    pub(crate) fn mark_unavailable(&self, adapter_names: Vec<String>, error: String) {
        match self.state.lock() {
            Ok(mut state) => {
                state.enabled = true;
                state.selected_names = adapter_names;
                state.active_names.clear();
                state.proxy = None;
                state.unavailable_error = Some(error);
            }
            Err(error) => {
                eprintln!("[network] Could not record Multi-Network startup failure: {error}");
            }
        }
    }

    pub(crate) fn proxy_url(&self) -> Result<Option<String>, String> {
        let state = self
            .state
            .lock()
            .map_err(|error| format!("Could not access network proxy state: {error}"))?;
        if !state.enabled {
            return Ok(None);
        }
        if let Some(error) = &state.unavailable_error {
            return Err(format!("Multi-Network is unavailable: {error}"));
        }
        if state.active_names != state.selected_names {
            return Err("Multi-Network adapters have not been activated.".to_string());
        }
        state
            .proxy
            .as_ref()
            .map(|proxy| format!("socks5://127.0.0.1:{}", proxy.local_addr().port()))
            .map(Some)
            .ok_or_else(|| "Multi-Network proxy is not running.".to_string())
    }

    pub(crate) fn resolve_proxy(
        &self,
        explicit_proxy: Option<String>,
    ) -> Result<Option<String>, String> {
        let internal_proxy = self.proxy_url()?;
        let explicit_proxy = explicit_proxy.filter(|proxy| !proxy.trim().is_empty());
        if internal_proxy.is_some() && explicit_proxy.is_some() {
            return Err(
                "A custom proxy cannot be used while Multi-Network is enabled.".to_string(),
            );
        }
        Ok(internal_proxy.or(explicit_proxy))
    }
}

pub(crate) fn apply_internal_proxy(
    args: &mut Vec<String>,
    proxy_url: Option<&str>,
) -> Result<(), String> {
    let Some(proxy_url) = proxy_url else {
        return Ok(());
    };

    let mut index = 0;
    while index < args.len() {
        if args[index] == "--proxy" || args[index].starts_with("--proxy=") {
            return Err(
                "A per-download proxy cannot be combined with Multi-Network routing.".to_string(),
            );
        }
        if args[index] == "--source-address" || args[index].starts_with("--source-address=") {
            return Err(
                "A single adapter source cannot be combined with Multi-Network routing."
                    .to_string(),
            );
        }
        if args[index] == "--downloader" || args[index].starts_with("--downloader=") {
            return Err(
                "Multi-Network requires yt-dlp's built-in downloader; external downloaders are not supported."
                    .to_string(),
            );
        }
        index += 1;
    }

    args.push("--proxy".to_string());
    args.push(proxy_url.to_string());
    if !args.iter().any(|argument| argument == "--force-ipv4") {
        args.push("--force-ipv4".to_string());
    }
    Ok(())
}

pub(crate) fn discover_adapters() -> Result<Vec<NetworkAdapter>, String> {
    #[cfg(target_os = "linux")]
    {
        let output = Command::new("ip")
            .args(["-j", "-4", "address", "show", "up"])
            .output()
            .map_err(|error| format!("Could not enumerate Linux network adapters: {error}"))?;
        if !output.status.success() {
            return Err(format!(
                "Could not enumerate Linux network adapters: {}",
                String::from_utf8_lossy(&output.stderr).trim()
            ));
        }
        let interfaces: Vec<serde_json::Value> = serde_json::from_slice(&output.stdout)
            .map_err(|error| format!("Invalid `ip` adapter response: {error}"))?;
        let mut adapters = Vec::new();
        for interface in interfaces {
            let Some(name) = interface.get("ifname").and_then(serde_json::Value::as_str) else {
                continue;
            };
            if name.is_empty()
                || !name
                    .chars()
                    .all(|character| character.is_ascii_alphanumeric() || "_.-".contains(character))
            {
                continue;
            }
            let Some(interface_index) = interface
                .get("ifindex")
                .and_then(serde_json::Value::as_u64)
                .and_then(|index| u32::try_from(index).ok())
            else {
                continue;
            };
            let Some(addresses) = interface
                .get("addr_info")
                .and_then(serde_json::Value::as_array)
            else {
                continue;
            };
            let ip = addresses.iter().find_map(|address| {
                let local = address.get("local").and_then(serde_json::Value::as_str)?;
                let parsed = local.parse::<IpAddr>().ok()?;
                (parsed.is_ipv4()
                    && is_usable_source_address(parsed)
                    && !matches!(parsed, IpAddr::V4(address) if {
                        let octets = address.octets();
                        octets[0] == 169 && octets[1] == 254
                    }))
                .then(|| parsed.to_string())
            });
            let Some(ip) = ip else {
                continue;
            };
            let hardware_interface = std::path::Path::new("/sys/class/net")
                .join(name)
                .join("device")
                .exists();
            adapters.push(NetworkAdapter {
                name: name.to_string(),
                ip,
                interface_index,
                hardware_interface,
            });
        }
        Ok(adapters)
    }

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;

        let script = r#"
$adapters = Get-NetAdapter | Where-Object { $_.Status -eq 'Up' }
$result = foreach ($a in $adapters) {
    $ip = Get-NetIPAddress -InterfaceIndex $a.IfIndex -AddressFamily IPv4 -ErrorAction SilentlyContinue |
          Where-Object { $_.IPAddress -notlike '169.254.*' } |
          Select-Object -First 1 -ExpandProperty IPAddress
    if ($ip) {
        [PSCustomObject]@{
            Name = $a.Name
            IP = $ip
            InterfaceIndex = [uint32]$a.IfIndex
            HardwareInterface = [bool]$a.HardwareInterface
        }
    }
}
$result | ConvertTo-Json -Compress
"#;

        let output = Command::new("powershell")
            .args(["-NoProfile", "-NonInteractive", "-Command", script])
            .creation_flags(0x08000000)
            .output()
            .map_err(|error| format!("Could not enumerate network adapters: {error}"))?;
        if !output.status.success() {
            return Err(format!(
                "Could not enumerate network adapters: {}",
                String::from_utf8_lossy(&output.stderr).trim()
            ));
        }
        let raw = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if raw.is_empty() {
            return Ok(Vec::new());
        }

        #[derive(serde::Deserialize)]
        struct RawAdapter {
            #[serde(rename = "Name")]
            name: String,
            #[serde(rename = "IP")]
            ip: String,
            #[serde(rename = "InterfaceIndex")]
            interface_index: u32,
            #[serde(rename = "HardwareInterface")]
            hardware_interface: bool,
        }

        let adapters: Vec<RawAdapter> = if raw.starts_with('[') {
            serde_json::from_str(&raw)
                .map_err(|error| format!("Invalid network adapter response: {error}"))?
        } else {
            vec![serde_json::from_str(&raw)
                .map_err(|error| format!("Invalid network adapter response: {error}"))?]
        };
        Ok(adapters
            .into_iter()
            .map(|adapter| NetworkAdapter {
                name: adapter.name,
                ip: adapter.ip,
                interface_index: adapter.interface_index,
                hardware_interface: adapter.hardware_interface,
            })
            .collect())
    }

    #[cfg(not(any(target_os = "windows", target_os = "linux")))]
    {
        Ok(Vec::new())
    }
}

const MAX_CONNECTIONS: usize = 128;
const SOCKS_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(15);
const OUTBOUND_CONNECT_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Clone, Debug)]
pub struct AdapterRoute {
    pub source_address: IpAddr,
    pub interface_index: Option<u32>,
}

pub struct Socks5Proxy {
    local_addr: SocketAddr,
    shutdown: Arc<AtomicBool>,
    accept_thread: Option<JoinHandle<()>>,
}

impl Socks5Proxy {
    pub fn start(bind_address: SocketAddr, routes: Vec<AdapterRoute>) -> io::Result<Self> {
        if !bind_address.ip().is_loopback() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "The SOCKS5 proxy must bind to a loopback address.",
            ));
        }
        if routes.is_empty() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "At least one network adapter route is required.",
            ));
        }
        if routes
            .iter()
            .any(|route| !is_usable_source_address(route.source_address))
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Adapter source addresses must be specific unicast addresses.",
            ));
        }
        if routes.iter().any(|route| route.interface_index == Some(0)) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Network interface indexes must be non-zero.",
            ));
        }

        let listener = TcpListener::bind(bind_address)?;
        listener.set_nonblocking(true)?;
        let local_addr = listener.local_addr()?;
        let routes = Arc::new(routes);
        let next_route = Arc::new(AtomicUsize::new(0));
        let active_connections = Arc::new(AtomicUsize::new(0));
        let shutdown = Arc::new(AtomicBool::new(false));
        let accept_shutdown = Arc::clone(&shutdown);

        let accept_thread = thread::Builder::new()
            .name("vid-dl-socks5-accept".to_string())
            .spawn(move || {
                while !accept_shutdown.load(Ordering::Acquire) {
                    match listener.accept() {
                        Ok((client, _)) => {
                            if let Err(error) = client.set_nonblocking(false) {
                                eprintln!(
                                    "[network] Could not configure accepted SOCKS5 connection: {error}"
                                );
                                continue;
                            }
                            let active = Arc::clone(&active_connections);
                            if active
                                .fetch_update(Ordering::AcqRel, Ordering::Acquire, |current| {
                                    (current < MAX_CONNECTIONS).then_some(current + 1)
                                })
                                .is_err()
                            {
                                eprintln!(
                                    "[network] SOCKS5 connection limit reached; rejecting client"
                                );
                                continue;
                            }

                            let routes = Arc::clone(&routes);
                            let next_route = Arc::clone(&next_route);
                            let worker_active = Arc::clone(&active);
                            if let Err(error) = thread::Builder::new()
                                .name("vid-dl-socks5-client".to_string())
                                .spawn(move || {
                                    let _connection = ConnectionGuard(worker_active);
                                    if let Err(error) = serve_client(client, &routes, &next_route) {
                                        eprintln!("[network] SOCKS5 client failed: {error}");
                                    }
                                })
                            {
                                active.fetch_sub(1, Ordering::AcqRel);
                                eprintln!(
                                    "[network] Could not start SOCKS5 client worker: {error}"
                                );
                            }
                        }
                        Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                            thread::sleep(Duration::from_millis(20));
                        }
                        Err(error) => {
                            eprintln!("[network] SOCKS5 listener failed: {error}");
                            break;
                        }
                    }
                }
            })?;

        Ok(Self {
            local_addr,
            shutdown,
            accept_thread: Some(accept_thread),
        })
    }

    pub fn local_addr(&self) -> SocketAddr {
        self.local_addr
    }
}

impl Drop for Socks5Proxy {
    fn drop(&mut self) {
        self.shutdown.store(true, Ordering::Release);
        if let Some(thread) = self.accept_thread.take() {
            if thread.join().is_err() {
                eprintln!("[network] SOCKS5 listener thread panicked during shutdown");
            }
        }
    }
}

struct ConnectionGuard(Arc<AtomicUsize>);

impl Drop for ConnectionGuard {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::AcqRel);
    }
}

fn serve_client(
    mut client: TcpStream,
    routes: &[AdapterRoute],
    next_route: &AtomicUsize,
) -> io::Result<()> {
    client.set_read_timeout(Some(SOCKS_HANDSHAKE_TIMEOUT))?;
    if !negotiate_no_auth(&mut client)? {
        return Ok(());
    }

    let target = match read_connect_request(&mut client)? {
        Ok(target) => target,
        Err(reply) => {
            write_reply(&mut client, reply, None)?;
            return Ok(());
        }
    };

    let mut last_error = None;
    for address in target {
        match connect_via_adapter(address, routes, next_route) {
            Ok(remote) => {
                client.set_read_timeout(None)?;
                write_reply(&mut client, 0, remote.local_addr().ok())?;
                return relay(client, remote);
            }
            Err(error) => last_error = Some(error),
        }
    }

    let error = last_error.unwrap_or_else(|| {
        io::Error::new(
            io::ErrorKind::AddrNotAvailable,
            "The destination has no address compatible with a configured adapter.",
        )
    });
    write_reply(&mut client, socks_reply_for_error(&error), None)?;
    Err(error)
}

fn negotiate_no_auth(client: &mut TcpStream) -> io::Result<bool> {
    let mut greeting = [0; 2];
    client.read_exact(&mut greeting)?;
    if greeting[0] != 5 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Unsupported SOCKS protocol version.",
        ));
    }

    let mut methods = vec![0; greeting[1] as usize];
    client.read_exact(&mut methods)?;
    let selected_method = if methods.contains(&0) { 0 } else { 0xff };
    client.write_all(&[5, selected_method])?;
    Ok(selected_method == 0)
}

fn read_connect_request(client: &mut TcpStream) -> io::Result<Result<Vec<SocketAddr>, u8>> {
    let mut header = [0; 4];
    client.read_exact(&mut header)?;
    if header[0] != 5 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Unsupported SOCKS protocol version.",
        ));
    }
    if header[1] != 1 {
        return Ok(Err(7));
    }
    if header[2] != 0 {
        return Ok(Err(1));
    }

    let host = match header[3] {
        1 => {
            let mut octets = [0; 4];
            client.read_exact(&mut octets)?;
            IpAddr::from(octets).to_string()
        }
        4 => {
            let mut octets = [0; 16];
            client.read_exact(&mut octets)?;
            IpAddr::from(octets).to_string()
        }
        3 => {
            let mut length = [0];
            client.read_exact(&mut length)?;
            if length[0] == 0 {
                return Ok(Err(8));
            }
            let mut domain = vec![0; length[0] as usize];
            client.read_exact(&mut domain)?;
            String::from_utf8(domain)
                .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?
        }
        _ => return Ok(Err(8)),
    };

    let mut port_bytes = [0; 2];
    client.read_exact(&mut port_bytes)?;
    let port = u16::from_be_bytes(port_bytes);
    if port == 0 {
        return Ok(Err(8));
    }

    let addresses = match (host.as_str(), port).to_socket_addrs() {
        Ok(addresses) => addresses.collect::<Vec<_>>(),
        Err(_) => return Ok(Err(4)),
    };
    if addresses.is_empty() {
        return Ok(Err(4));
    }
    Ok(Ok(addresses))
}

fn is_usable_source_address(address: IpAddr) -> bool {
    match address {
        IpAddr::V4(address) => !address.is_unspecified() && !address.is_multicast(),
        IpAddr::V6(address) => !address.is_unspecified() && !address.is_multicast(),
    }
}

fn connect_via_adapter(
    destination: SocketAddr,
    routes: &[AdapterRoute],
    next_route: &AtomicUsize,
) -> io::Result<TcpStream> {
    let start = next_route.fetch_add(1, Ordering::Relaxed) % routes.len();
    let mut last_error = None;
    let mut compatible_routes = 0;

    for offset in 0..routes.len() {
        let route = &routes[(start + offset) % routes.len()];
        if route.source_address.is_ipv4() != destination.is_ipv4() {
            continue;
        }
        compatible_routes += 1;

        match connect_from_source(destination, route) {
            Ok(stream) => return Ok(stream),
            Err(error) => last_error = Some(error),
        }
    }

    if compatible_routes == 0 {
        return Err(io::Error::new(
            io::ErrorKind::AddrNotAvailable,
            "No configured adapter supports the destination address family.",
        ));
    }
    Err(last_error.expect("a compatible route must have been attempted"))
}

fn connect_from_source(destination: SocketAddr, route: &AdapterRoute) -> io::Result<TcpStream> {
    let source = SocketAddr::new(route.source_address, 0);
    let domain = if destination.is_ipv4() {
        Domain::IPV4
    } else {
        Domain::IPV6
    };
    let socket = Socket::new(domain, Type::STREAM, Some(Protocol::TCP))?;

    #[cfg(target_os = "windows")]
    if let Some(interface_index) = route.interface_index {
        set_windows_unicast_interface(&socket, destination.is_ipv4(), interface_index)?;
    }

    #[cfg(not(target_os = "windows"))]
    if route.interface_index.is_some() {
        return Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "Interface-index binding is supported only on Windows.",
        ));
    }

    socket.bind(&source.into())?;
    socket.connect_timeout(&destination.into(), OUTBOUND_CONNECT_TIMEOUT)?;
    socket.set_nonblocking(false)?;
    Ok(socket.into())
}

#[cfg(target_os = "windows")]
fn set_windows_unicast_interface(
    socket: &Socket,
    ipv4: bool,
    interface_index: u32,
) -> io::Result<()> {
    use std::os::windows::io::AsRawSocket;
    use windows_sys::Win32::Networking::WinSock::{
        setsockopt, IPPROTO_IP, IPPROTO_IPV6, IPV6_UNICAST_IF, IP_UNICAST_IF,
    };

    let (level, option) = if ipv4 {
        (IPPROTO_IP, IP_UNICAST_IF)
    } else {
        (IPPROTO_IPV6, IPV6_UNICAST_IF)
    };
    let value = interface_index.to_be();
    let result = unsafe {
        setsockopt(
            socket.as_raw_socket() as _,
            level,
            option,
            &value as *const u32 as *const u8,
            std::mem::size_of_val(&value) as i32,
        )
    };
    if result == -1 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

fn write_reply(
    client: &mut TcpStream,
    reply: u8,
    bound_address: Option<SocketAddr>,
) -> io::Result<()> {
    let address = bound_address.unwrap_or_else(|| SocketAddr::from(([0, 0, 0, 0], 0)));
    let mut response = vec![5, reply, 0];
    match address {
        SocketAddr::V4(address) => {
            response.push(1);
            response.extend_from_slice(&address.ip().octets());
            response.extend_from_slice(&address.port().to_be_bytes());
        }
        SocketAddr::V6(address) => {
            response.push(4);
            response.extend_from_slice(&address.ip().octets());
            response.extend_from_slice(&address.port().to_be_bytes());
        }
    }
    client.write_all(&response)
}

fn socks_reply_for_error(error: &io::Error) -> u8 {
    match error.kind() {
        io::ErrorKind::ConnectionRefused => 5,
        io::ErrorKind::TimedOut => 6,
        io::ErrorKind::AddrNotAvailable | io::ErrorKind::NotFound => 4,
        io::ErrorKind::NetworkUnreachable => 3,
        _ => 1,
    }
}

fn relay(client: TcpStream, remote: TcpStream) -> io::Result<()> {
    let mut client_reader = client.try_clone()?;
    let mut remote_writer = remote.try_clone()?;
    let mut remote_reader = remote.try_clone()?;
    let mut client_writer = client.try_clone()?;

    let upstream = thread::Builder::new()
        .name("vid-dl-socks5-upstream".to_string())
        .spawn(move || io::copy(&mut client_reader, &mut remote_writer))?;
    let downstream_result = io::copy(&mut remote_reader, &mut client_writer);

    let _ = client.shutdown(Shutdown::Both);
    let _ = remote.shutdown(Shutdown::Both);
    let upstream_result = upstream
        .join()
        .map_err(|_| io::Error::other("SOCKS5 upstream relay thread panicked"))?;
    downstream_result?;
    upstream_result?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{
        apply_internal_proxy, connect_via_adapter, AdapterRoute, NetworkProxyManager, Socks5Proxy,
    };
    use std::{
        io::{Read, Write},
        net::{IpAddr, Ipv4Addr, SocketAddr, TcpListener, TcpStream},
        sync::atomic::AtomicUsize,
        thread,
        time::Duration,
    };

    fn route() -> AdapterRoute {
        AdapterRoute {
            source_address: IpAddr::V4(Ipv4Addr::LOCALHOST),
            interface_index: None,
        }
    }

    #[test]
    fn proxy_is_loopback_only_and_requires_a_route() {
        let no_routes = Socks5Proxy::start(SocketAddr::from(([127, 0, 0, 1], 0)), Vec::new())
            .err()
            .expect("proxy must not start without an adapter route");
        assert_eq!(no_routes.kind(), std::io::ErrorKind::InvalidInput);

        let non_loopback = Socks5Proxy::start(SocketAddr::from(([0, 0, 0, 0], 0)), vec![route()])
            .err()
            .expect("proxy must never listen on a non-loopback address");
        assert_eq!(non_loopback.kind(), std::io::ErrorKind::InvalidInput);

        let unspecified_source = Socks5Proxy::start(
            SocketAddr::from(([127, 0, 0, 1], 0)),
            vec![AdapterRoute {
                source_address: IpAddr::V4(Ipv4Addr::UNSPECIFIED),
                interface_index: None,
            }],
        )
        .err()
        .expect("an unspecified source address must not be accepted");
        assert_eq!(unspecified_source.kind(), std::io::ErrorKind::InvalidInput);
    }

    #[test]
    fn connects_through_the_selected_source_and_relays_data() {
        let destination = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let destination_addr = destination.local_addr().unwrap();
        let server = thread::spawn(move || {
            let (mut stream, peer) = destination.accept().unwrap();
            assert_eq!(peer.ip(), IpAddr::V4(Ipv4Addr::LOCALHOST));
            let mut payload = [0; 4];
            stream.read_exact(&mut payload).unwrap();
            stream.write_all(&payload).unwrap();
        });

        let proxy =
            Socks5Proxy::start(SocketAddr::from(([127, 0, 0, 1], 0)), vec![route()]).unwrap();
        let mut client = TcpStream::connect(proxy.local_addr()).unwrap();
        client
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();

        client.write_all(&[5, 1, 0]).unwrap();
        let mut greeting = [0; 2];
        client.read_exact(&mut greeting).unwrap();
        assert_eq!(greeting, [5, 0]);

        let target = destination_addr
            .ip()
            .to_string()
            .parse::<Ipv4Addr>()
            .unwrap();
        let mut request = vec![5, 1, 0, 1];
        request.extend_from_slice(&target.octets());
        request.extend_from_slice(&destination_addr.port().to_be_bytes());
        client.write_all(&request).unwrap();

        let mut reply = [0; 10];
        client.read_exact(&mut reply).unwrap();
        assert_eq!(&reply[..4], &[5, 0, 0, 1]);

        client.write_all(b"test").unwrap();
        let mut echoed = [0; 4];
        client.read_exact(&mut echoed).unwrap();
        assert_eq!(&echoed, b"test");

        drop(client);
        drop(proxy);
        server.join().unwrap();
    }

    #[test]
    fn rejects_socks5_requests_without_no_authentication() {
        let proxy =
            Socks5Proxy::start(SocketAddr::from(([127, 0, 0, 1], 0)), vec![route()]).unwrap();
        let mut client = TcpStream::connect(proxy.local_addr()).unwrap();
        client
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        client.write_all(&[5, 1, 2]).unwrap();

        let mut response = [0; 2];
        client.read_exact(&mut response).unwrap();
        assert_eq!(response, [5, 0xff]);
    }

    #[test]
    fn reports_unsupported_socks5_commands() {
        let proxy =
            Socks5Proxy::start(SocketAddr::from(([127, 0, 0, 1], 0)), vec![route()]).unwrap();
        let mut client = TcpStream::connect(proxy.local_addr()).unwrap();
        client
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        client.write_all(&[5, 1, 0]).unwrap();
        let mut greeting = [0; 2];
        client.read_exact(&mut greeting).unwrap();
        assert_eq!(greeting, [5, 0]);

        client.write_all(&[5, 3, 0, 1]).unwrap();
        let mut response = [0; 10];
        client.read_exact(&mut response).unwrap();
        assert_eq!(response[1], 7);
    }

    #[test]
    fn applies_internal_proxy_and_rejects_conflicting_route_options() {
        let proxy_url = "socks5://127.0.0.1:12345";
        let mut args = vec!["-f".to_string(), "best".to_string()];
        apply_internal_proxy(&mut args, Some(proxy_url)).unwrap();
        assert!(args
            .windows(2)
            .any(|pair| pair[0] == "--proxy" && pair[1] == proxy_url));
        assert!(args.iter().any(|argument| argument == "--force-ipv4"));

        for conflicting_args in [
            vec!["--proxy".to_string(), "http://proxy.example".to_string()],
            vec!["--source-address".to_string(), "192.0.2.10".to_string()],
            vec!["--downloader".to_string(), "aria2c".to_string()],
        ] {
            assert!(apply_internal_proxy(&mut conflicting_args.clone(), Some(proxy_url)).is_err());
        }
    }

    #[test]
    fn assigns_new_connections_round_robin_to_source_addresses() {
        let destination = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let destination_addr = destination.local_addr().unwrap();
        let routes = [
            route(),
            AdapterRoute {
                source_address: IpAddr::V4(Ipv4Addr::new(127, 0, 0, 2)),
                interface_index: None,
            },
        ];
        let next_route = AtomicUsize::new(0);

        for expected_source in [Ipv4Addr::LOCALHOST, Ipv4Addr::new(127, 0, 0, 2)] {
            let outbound = connect_via_adapter(destination_addr, &routes, &next_route).unwrap();
            let (accepted, peer) = destination.accept().unwrap();
            assert_eq!(peer.ip(), IpAddr::V4(expected_source));
            drop(accepted);
            drop(outbound);
        }
    }

    #[test]
    fn validates_multinetwork_selection_before_adapter_discovery() {
        let manager = NetworkProxyManager::default();
        assert!(manager
            .configure(true, vec!["Ethernet".to_string()], false)
            .unwrap_err()
            .contains("at least two"));
        assert!(manager
            .configure(
                true,
                vec!["Ethernet".to_string(), "Wi-Fi".to_string()],
                true
            )
            .unwrap_err()
            .contains("custom proxy"));
    }
}
