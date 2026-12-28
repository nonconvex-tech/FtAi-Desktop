//! 手工核对：`cargo run -p ftai-tls --example probe -- <https 地址>`，看这台机器的信任库认不认它的证书。

#[tokio::main]
async fn main() {
    for url in std::env::args().skip(1) {
        let client = ftai_tls::http_client().build().expect("client");
        match client.get(&url).send().await {
            Ok(response) => println!("{url}: {} {:?}", response.status(), response.version()),
            Err(error) => {
                let mut source: Option<&dyn std::error::Error> = Some(&error);
                let mut chain = Vec::new();
                while let Some(error) = source {
                    chain.push(error.to_string());
                    source = error.source();
                }
                println!("{url}: {}", chain.join(": "));
            }
        }
    }
}
