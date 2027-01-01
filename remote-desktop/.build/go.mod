module nodihq.remote-desktop

go 1.26.0

require github.com/nodihq/sdk v0.5.0

// Certificates that Windows creates for RDP can have negative serial numbers.
godebug x509negativeserial=1
