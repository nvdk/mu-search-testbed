defmodule Dispatcher do
  use Matcher

  define_accept_types [
    json: ["application/json", "application/vnd.api+json"],
    any: ["*/*"]
  ]

  define_layers [ :api, :not_found ]

  get "/documents/*path", %{ layer: :api, accept: %{ any: true } } do
    Proxy.forward conn, path, "http://search/documents/"
  end

  match "/*_", %{ layer: :not_found } do
    send_resp( conn, 404, "Route not found" )
  end
end
